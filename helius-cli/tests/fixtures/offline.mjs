// Preloaded into CLI processes that tests spawn: no network, so no usage events.
globalThis.fetch = () => Promise.reject(new Error("offline (test)"));
