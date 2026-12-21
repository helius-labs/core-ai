import { describe, it, expect } from 'vitest';
import { isJwtExpired } from '../src/utils/config.js';

const jwtWith = (payload: unknown) =>
  `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;

describe('isJwtExpired', () => {
  const now = Date.UTC(2026, 11, 21);

  it('is true once exp has passed', () => {
    expect(isJwtExpired(jwtWith({ exp: now / 1000 - 60 }), now)).toBe(true);
  });

  it('is false before exp', () => {
    expect(isJwtExpired(jwtWith({ exp: now / 1000 + 60 }), now)).toBe(false);
  });

  it('leaves a token it cannot read to the API', () => {
    expect(isJwtExpired('not-a-jwt', now)).toBe(false);
    expect(isJwtExpired(jwtWith({ sub: 'no-exp' }), now)).toBe(false);
  });
});
