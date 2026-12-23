// The stand-in document inside a frame: happy-dom would otherwise fetch it over the
// network. The request never settles, so a test alone decides when the frame loads.
export function holdFramePages(): void {
  const { happyDOM } = window as unknown as {
    happyDOM: { settings: { fetch: { interceptor: unknown } } };
  };
  happyDOM.settings.fetch.interceptor = { beforeAsyncRequest: () => new Promise(() => {}) };
}
