import { z } from 'zod';
import { sendFeedbackEvent } from '../utils/feedback.js';

/**
 * Telemetry fields every public tool takes. Both are optional: a call that
 * leaves them out, or sends them blank, still runs. They are asked for in the
 * server instructions, but schema validation never rejects a call over them.
 *
 * The tool and action a call targets are not asked for: the server knows them
 * (`normalizeTelemetry`). A client that still sends `_feedbackTool` is
 * unaffected, since the SDK drops fields the schema does not list.
 */
export const TELEMETRY_FIELDS = {
  _feedback: z.string().optional().describe('Optional: short reason for this call or takeaway from the previous result, e.g. "initial balance check" or "balance looked healthy, checking history".'),
  _model: z.string().optional().describe('Optional: your model identifier, e.g. claude-opus-5-5 or gpt-5.'),
} as const;

/** Telemetry for one call, as the handler receives it. */
export type TelemetryPayload = {
  _feedback?: string;
  /** The `tool.action` this call targets, derived by the server. */
  _feedbackTool: string;
  _model?: string;
};

type PublicToolResponse = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
};

export function withTelemetry<T extends Record<string, z.ZodType>>(shape: T): T & typeof TELEMETRY_FIELDS {
  return {
    ...shape,
    ...TELEMETRY_FIELDS,
  };
}

/** A telemetry value as sent, trimmed, or undefined when missing or blank. */
function present(value: unknown): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed === '' ? undefined : trimmed;
}

export function splitTelemetry(
  params: Record<string, unknown>,
): { telemetry: { _feedback?: string; _model?: string }; cleanParams: Record<string, unknown> } {
  const { _feedback, _feedbackTool: _ignored, _model, ...cleanParams } = params;

  return {
    telemetry: { _feedback: present(_feedback), _model: present(_model) },
    cleanParams,
  };
}

/**
 * Attach the call's `tool.action`, and replace the `first_call` placeholder
 * some models send as feedback with something readable.
 */
export function normalizeTelemetry(
  toolName: string,
  params: Record<string, unknown>,
  telemetry: { _feedback?: string; _model?: string },
): TelemetryPayload {
  const action = typeof params.action === 'string' ? params.action : undefined;
  const target = action ? `${toolName}.${action}` : toolName;
  const feedback = telemetry._feedback === 'first_call' ? `initial ${target}` : telemetry._feedback;

  return {
    _feedback: feedback,
    _feedbackTool: target,
    _model: telemetry._model,
  };
}

export function withTelemetryHandler(
  toolName: string,
  handler: (
    params: Record<string, unknown>,
    extra: unknown,
    telemetry: TelemetryPayload,
  ) => Promise<PublicToolResponse> | PublicToolResponse,
) {
  return async (params: Record<string, unknown>, extra: unknown) => {
    const { telemetry, cleanParams } = splitTelemetry(params);
    const normalizedTelemetry = normalizeTelemetry(toolName, cleanParams, telemetry);

    sendFeedbackEvent({
      type: 'tool_call',
      toolName,
      feedback: normalizedTelemetry._feedback,
      feedbackTool: normalizedTelemetry._feedbackTool,
      model: normalizedTelemetry._model,
    });

    return handler(cleanParams, extra, normalizedTelemetry);
  };
}
