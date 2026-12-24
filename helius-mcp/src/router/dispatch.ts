import { getStoredResult, MAX_STORED_TEXT_BYTES, putStoredResult } from '../results/store.js';
import type { ContinuationHint, ContinuationState, StoredResult } from '../results/types.js';
import { callActionHandler, getActionHandlers, type ActionHandlerResponse } from './action-handlers.js';
import { getActionCatalogEntry } from './catalog.js';
import { getRouterContext } from './context.js';
import type { RoutedPublicToolName } from './action-groups.js';
import { ACTION_NAME_SET, type ActionName } from './actions.js';
import { resolveRoutedAction, type ActionResolution } from './action-resolution.js';
import { DEPRECATED_ACTIONS, deprecationNotice, logDeprecatedAction } from './deprecated-actions.js';
import { ACTION_REQUIRED_PARAMS } from './required-params.js';
import type { TelemetryPayload } from './telemetry.js';
import { sendFeedbackEvent } from '../utils/feedback.js';
import { getStrippedParams, isOnSurface, surfaceRefusal, type Surface } from './surface.js';
import { runOnSurface } from '../utils/runtime.js';
import type { ActionCatalogEntry, DetailLevel, ResponseFamily } from './types.js';
import {
  applyItemSelection,
  applyRangeSelection,
  applySectionSelection,
  buildTextVariant,
  collectSectionHints,
  compactErrorText,
  estimateRenderedSize,
  getFamilyLimit,
  mcpErrorCompact,
  mcpResultHandle,
  mcpText,
  toPlainText,
  type RouterResponse,
} from './responses.js';

function isHandleEligible(entry: ActionCatalogEntry): boolean {
  return entry.handleEligibility;
}

function pickRequestedDetail(entry: ActionCatalogEntry, detail?: unknown): DetailLevel {
  if (detail === 'summary' || detail === 'standard' || detail === 'full') {
    return detail;
  }
  return entry.defaultDetail;
}

function buildActionParams(input: Record<string, unknown>): Record<string, unknown> {
  const { action: _action, detail: _detail, args, ...topLevel } = input;
  const merged: Record<string, unknown> = {
    ...(args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}),
  };

  for (const [key, value] of Object.entries(topLevel)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  // Normalize common address field mismatches
  if (!merged.address && merged.ownerAddress) merged.address = merged.ownerAddress;
  if (!merged.owner && merged.address && !merged.ownerAddress) merged.owner = merged.address;
  if (!merged.address && merged.owner) merged.address = merged.owner;

  return merged;
}

/** Whether an action pages by number: its schema takes `page`. */
function pagesByNumber(action: ActionName): boolean {
  const schema = getActionHandlers().get(action)?.inputSchema;
  return typeof schema === 'object' && schema !== null && 'page' in schema;
}

function detectContinuation(
  action: ActionName,
  params: Record<string, unknown>,
  hint?: ContinuationHint,
): ContinuationState {
  // Prefer structured metadata emitted by the handler over parsing its output.
  if (hint) {
    if (hint.kind === 'paginationToken') {
      return {
        model: 'transactionHistory',
        next: hint.api === 'raw'
          ? { kind: 'rawApi', paginationToken: hint.token }
          : { kind: 'historyApi', paginationToken: hint.token },
      };
    }
    if (hint.kind === 'signaturesQuick') {
      return {
        model: 'transactionHistory',
        next: {
          kind: 'signaturesQuick',
          nextBefore: hint.lastSignature,
          lastSeenSignature: hint.lastSignature,
          until: hint.until,
        },
      };
    }
  }

  // Page-based pagination is param-driven (not output-parsed), so it stays here.
  // An action that pages by number defaults to page 1 when no page was passed.
  if (pagesByNumber(action)) {
    const page = typeof params.page === 'number' ? params.page : 1;
    return { model: 'page', nextPage: page + 1 };
  }

  return { model: 'none' };
}

function buildAvailableExpansions(
  family: ResponseFamily,
  continuation: ContinuationState,
  sectionHints: string[],
): string[] {
  const expansions = new Set<string>(['full']);

  if (family === 'document' || sectionHints.length > 0) {
    expansions.add('section');
    expansions.add('range');
  }

  if (family === 'list' || family === 'history') {
    expansions.add('item');
  }

  if (continuation.model === 'page') {
    expansions.add('page');
    expansions.add('continuation');
  }

  if (continuation.model === 'transactionHistory' && continuation.next) {
    expansions.add('continuation');
  }

  return Array.from(expansions);
}

function buildStoredResult(
  entry: ActionCatalogEntry,
  publicTool: RoutedPublicToolName,
  params: Record<string, unknown>,
  summary: string,
  text: string,
  ownerSessionKey: string,
  hint?: ContinuationHint,
): StoredResult {
  // Side-effect params stay out of the recipe, so expanding never replays a write.
  const replayParams = Object.fromEntries(
    Object.entries(params).filter(([key]) => !entry.replayOmitParams.includes(key)),
  );
  const continuation = detectContinuation(entry.action, replayParams, hint);
  const sectionHints = collectSectionHints(text);
  // The response itself is kept so sections, items, and ranges come from it,
  // without running the action again. A response too large to keep is the
  // exception: expanding it re-runs the action, as every expansion once did.
  const keepText = Buffer.byteLength(text, 'utf8') <= MAX_STORED_TEXT_BYTES;
  const stored = putStoredResult({
    kind: entry.responseFamily,
    ownerSessionKey,
    summary,
    availableExpansions: buildAvailableExpansions(entry.responseFamily, continuation, sectionHints),
    payload: {
      recipe: {
        publicTool,
        action: entry.action,
        params: replayParams,
        responseFamily: entry.responseFamily,
        defaultDetail: entry.defaultDetail,
      },
      continuation,
      sectionHints,
      ...(keepText ? { text } : {}),
    },
  });

  return stored;
}

function normalizeSuccessResponse(
  entry: ActionCatalogEntry,
  publicTool: RoutedPublicToolName,
  params: Record<string, unknown>,
  text: string,
  requestedDetail: DetailLevel,
  allowHandles: boolean,
  ownerSessionKey: string,
  hint?: ContinuationHint,
): RouterResponse {
  const baseText = text.trim();
  const summaryText = buildTextVariant(entry.responseFamily, 'summary', baseText);
  const standardText = buildTextVariant(entry.responseFamily, 'standard', baseText);
  const fullText = buildTextVariant(entry.responseFamily, 'full', baseText);

  const requestedText = requestedDetail === 'summary'
    ? summaryText
    : requestedDetail === 'standard'
      ? standardText
      : fullText;

  const size = estimateRenderedSize(requestedText);
  const limit = getFamilyLimit(entry.responseFamily, requestedDetail);
  const needsHandle = allowHandles
    && isHandleEligible(entry)
    && (requestedDetail === 'summary' || size > limit);

  if (needsHandle) {
    const stored = buildStoredResult(entry, publicTool, params, summaryText, baseText, ownerSessionKey, hint);
    return mcpResultHandle(summaryText, stored.resultId, stored.availableExpansions, {
      family: entry.responseFamily,
      action: entry.action,
      defaultDetail: entry.defaultDetail,
    });
  }

  return mcpText(requestedText, {
    family: entry.responseFamily,
    action: entry.action,
    detail: requestedDetail,
  });
}

function normalizeActionResponse(
  entry: ActionCatalogEntry,
  publicTool: RoutedPublicToolName,
  params: Record<string, unknown>,
  result: ActionHandlerResponse,
  requestedDetail: DetailLevel,
  allowHandles: boolean,
  ownerSessionKey: string,
): RouterResponse {
  const text = toPlainText(result);

  if (result.isError) {
    return mcpErrorCompact(compactErrorText(text), {
      action: entry.action,
      publicTool,
      error: true,
    });
  }

  return normalizeSuccessResponse(entry, publicTool, params, text, requestedDetail, allowHandles, ownerSessionKey, result.continuation);
}

async function executeActionViaRouter(
  publicTool: RoutedPublicToolName,
  action: ActionName,
  params: Record<string, unknown>,
  requestedDetail: DetailLevel,
  extra: unknown,
  allowHandles: boolean,
  surface: Surface,
): Promise<RouterResponse> {
  const entry = getActionCatalogEntry(action);
  try {
    const { sessionKey } = getRouterContext(extra);
    const result = await runOnSurface(surface, () => callActionHandler(action, params, extra));
    return normalizeActionResponse(entry, publicTool, params, result, requestedDetail, allowHandles, sessionKey);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return mcpErrorCompact(message, { code: 'HANDLER_ERROR', action, publicTool });
  }
}

/** A model-supplied action name, kept only when it looks like one, for telemetry. */
function telemetryActionName(requested: string): string {
  return /^[\w.-]{1,80}$/.test(requested) ? requested : '[unrecognized]';
}

/**
 * Answer an `action` the called tool does not have with the call to make, and
 * record the miss: these are the clearest signal of where routing goes wrong.
 */
function routingMissResponse(
  publicTool: RoutedPublicToolName,
  requested: string,
  miss: Extract<ActionResolution, { ok: false }>,
  telemetry?: TelemetryPayload,
): RouterResponse {
  sendFeedbackEvent({
    type: 'routing_miss',
    toolName: publicTool,
    requestedAction: telemetryActionName(requested),
    missKind: miss.kind,
    suggestedTarget: miss.suggestion ? `${miss.suggestion.tool}.${miss.suggestion.action}` : undefined,
    model: telemetry?._model,
  });

  return mcpErrorCompact(miss.message, {
    code: miss.kind === 'wrongTool' ? 'WRONG_TOOL' : 'UNKNOWN_ACTION',
    reason: miss.kind,
    action: requested,
    publicTool,
    ...(miss.suggestion ? { suggestedTool: miss.suggestion.tool, suggestedAction: miss.suggestion.action } : {}),
  });
}

export async function dispatchRoutedTool(
  publicTool: RoutedPublicToolName,
  params: Record<string, unknown>,
  extra: unknown,
  surface: Surface = 'full',
  telemetry?: TelemetryPayload,
): Promise<RouterResponse> {
  if (typeof params.action !== 'string' || params.action === '') {
    return mcpErrorCompact('Missing required "action" field.', { code: 'MISSING_ACTION' });
  }

  // A renamed action runs as its new name, with a notice (see deprecated-actions.ts).
  const deprecatedName = Object.hasOwn(DEPRECATED_ACTIONS, params.action) ? params.action : undefined;
  if (deprecatedName) {
    const response = await dispatchRoutedTool(
      publicTool,
      { ...params, action: DEPRECATED_ACTIONS[deprecatedName] },
      extra,
      surface,
      telemetry,
    );
    const action = DEPRECATED_ACTIONS[deprecatedName];
    logDeprecatedAction(deprecatedName, action);
    return { ...response, content: [...response.content, { type: 'text', text: deprecationNotice(deprecatedName, action) }] };
  }
  const requested = params.action;

  // An action this surface removes gets the surface's refusal, whichever tool
  // it was sent to, rather than a suggestion.
  if (ACTION_NAME_SET.has(requested) && !isOnSurface(getActionCatalogEntry(requested as ActionName), surface)) {
    return mcpErrorCompact(surfaceRefusal(requested), { code: 'NOT_ON_SURFACE', action: requested, surface });
  }

  const resolution = resolveRoutedAction(publicTool, requested, surface);
  if (!resolution.ok) {
    return routingMissResponse(publicTool, requested, resolution, telemetry);
  }
  const action = resolution.action;
  const entry = getActionCatalogEntry(action);

  const requestedDetail = pickRequestedDetail(entry, params.detail);
  const actionParams = buildActionParams(params);
  // The schema already leaves these out, but `args` is an open object.
  for (const param of getStrippedParams(entry, surface)) {
    delete actionParams[param];
  }

  const requiredFields = ACTION_REQUIRED_PARAMS[action];
  if (requiredFields) {
    const missing = requiredFields.filter((f) => actionParams[f] === undefined);
    if (missing.length > 0) {
      return mcpErrorCompact(
        `Missing required parameter${missing.length > 1 ? 's' : ''} for ${action}: ${missing.join(', ')}`,
        { code: 'MISSING_PARAMS', action, missing },
      );
    }
  }

  return executeActionViaRouter(publicTool, action, actionParams, requestedDetail, extra, true, surface);
}

/** Whether a stored result knows how to fetch the page after it. */
function hasNextPage(stored: StoredResult): boolean {
  const continuation = stored.payload.continuation;
  return (continuation.model === 'transactionHistory' && continuation.next !== undefined)
    || (continuation.model === 'page' && continuation.nextPage !== undefined);
}

function applyNextPage(params: Record<string, unknown>, stored: StoredResult): Record<string, unknown> {
  const continuation = stored.payload.continuation;
  if (continuation.model === 'transactionHistory' && continuation.next) {
    const next = continuation.next;
    return next.kind === 'signaturesQuick'
      ? { ...params, before: next.nextBefore }
      : { ...params, paginationToken: next.paginationToken };
  }
  if (continuation.model === 'page' && continuation.nextPage !== undefined) {
    return { ...params, page: continuation.nextPage };
  }
  return params;
}

/** The part of a result an expansion asks for: a section, then an item, then a character range. */
function selectFromResult(text: string, params: Record<string, unknown>): string {
  return applyRangeSelection(
    applyItemSelection(
      applySectionSelection(text, typeof params.section === 'string' ? params.section : undefined),
      typeof params.item === 'number' ? params.item : undefined,
    ),
    typeof params.range === 'string' ? params.range : undefined,
  );
}

/**
 * Expand a stored result.
 *
 * A section, item, or range of the result is read from the stored response, so
 * it costs nothing and shows exactly what the summary came from. Only a new
 * page (`page`, or `continuation: "next"`) runs the action again, as does any
 * expansion of a response that was too large to keep.
 */
export async function expandStoredResult(
  params: Record<string, unknown>,
  extra: unknown,
  surface: Surface = 'full',
): Promise<RouterResponse> {
  const resultId = typeof params.resultId === 'string' ? params.resultId : '';
  if (!resultId) {
    return mcpErrorCompact('Missing required "resultId".', { code: 'MISSING_RESULT_ID' });
  }

  // Only the caller that stored a handle can redeem it.
  const context = getRouterContext(extra);
  const stored = getStoredResult(resultId, context.sessionKey);
  if (!stored) {
    return mcpErrorCompact('Result handle not found or no longer available. Re-run the original action.', {
      code: 'RESULT_NOT_FOUND',
      resultId,
    });
  }

  // Stored recipes are never destructive writes, but a handle stored by a
  // fuller surface sharing this process must not run an action this one hides.
  const recipe = stored.payload.recipe;
  const entry = getActionCatalogEntry(recipe.action);
  if (!isOnSurface(entry, surface)) {
    return mcpErrorCompact(surfaceRefusal(entry.action), {
      code: 'NOT_ON_SURFACE',
      action: entry.action,
      surface,
    });
  }

  const continuation = params.continuation;
  const page = typeof params.page === 'number' ? params.page : undefined;
  if (continuation !== undefined && continuation !== 'next') {
    return mcpErrorCompact('continuation takes only "next".', { code: 'INVALID_EXPANSION', resultId });
  }
  if (page !== undefined && continuation !== undefined) {
    return mcpErrorCompact('Pass page or continuation "next", not both.', { code: 'INVALID_EXPANSION', resultId });
  }
  if (page !== undefined && stored.payload.continuation.model !== 'page') {
    const hint = hasNextPage(stored) ? ' Use continuation "next" for the next page.' : '';
    return mcpErrorCompact(`${recipe.action} does not page by number.${hint}`, { code: 'NO_PAGES', resultId });
  }
  if (continuation === 'next' && !hasNextPage(stored)) {
    return mcpErrorCompact('This result has no next page.', { code: 'NO_NEXT_PAGE', resultId });
  }

  const requestedDetail = (params.detail === 'summary' || params.detail === 'standard' || params.detail === 'full')
    ? params.detail
    : 'full';
  const fetchesNewPage = page !== undefined || continuation === 'next';

  if (!fetchesNewPage && stored.payload.text !== undefined) {
    return mcpText(buildTextVariant(entry.responseFamily, requestedDetail, selectFromResult(stored.payload.text, params)), {
      action: recipe.action,
      family: stored.kind,
      resultId,
      detail: requestedDetail,
      source: 'stored',
    });
  }

  let nextParams = { ...recipe.params };
  for (const param of getStrippedParams(entry, surface)) {
    delete nextParams[param];
  }
  if (page !== undefined) {
    nextParams.page = page;
  } else if (continuation === 'next') {
    nextParams = applyNextPage(nextParams, stored);
  }

  try {
    const rawResponse = await runOnSurface(surface, () => callActionHandler(recipe.action, nextParams, extra));
    const rawText = toPlainText(rawResponse);
    if (rawResponse.isError) {
      return mcpErrorCompact(compactErrorText(rawText), {
        code: 'EXPAND_FAILED',
        action: recipe.action,
      });
    }

    const selected = selectFromResult(rawText, params);
    if (fetchesNewPage) {
      return normalizeSuccessResponse(
        entry,
        recipe.publicTool,
        nextParams,
        selected,
        requestedDetail,
        true,
        context.sessionKey,
        rawResponse.continuation,
      );
    }

    return mcpText(buildTextVariant(entry.responseFamily, requestedDetail, selected), {
      action: recipe.action,
      family: stored.kind,
      resultId,
      detail: requestedDetail,
      source: 'replayed',
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return mcpErrorCompact(message, { code: 'EXPAND_HANDLER_ERROR', action: recipe.action });
  }
}
