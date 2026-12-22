import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    // Tests set the credential variables they need; a token in the developer's
    // shell must not stand in for the HELIUS_API_KEY ones they set.
    env: { HELIUS_API_TOKEN: '' },
  },
});
