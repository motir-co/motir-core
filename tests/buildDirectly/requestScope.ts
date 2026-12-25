// What only a request can honour, for a suite that calls server actions: who is signed in,
// and Next's not-found and redirect signals. The suite mocks the modules with these.
export class NotFoundSignal extends Error {}
export class RedirectSignal extends Error {
  constructor(readonly to: string) {
    super(`REDIRECT:${to}`);
  }
}

/** The signed-in person, or nobody. */
export const session = { userId: null as string | null };

export const authModule = async (importOriginal: () => Promise<unknown>) => ({
  ...((await importOriginal()) as object),
  getSession: async () => (session.userId ? { user: { id: session.userId, name: 'R' } } : null),
});
export const headersModule = () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
});
export const cacheModule = async (importOriginal: () => Promise<unknown>) => ({
  ...((await importOriginal()) as object),
  revalidatePath: () => undefined,
});
export const navigationModule = () => ({
  notFound: () => {
    throw new NotFoundSignal('NEXT_NOT_FOUND');
  },
  redirect: (to: string) => {
    throw new RedirectSignal(to);
  },
});
export const intlModule = async () => ({
  getLocale: async () => 'en',
  getTranslations: (await import('../helpers/serverPageHarness')).serverTranslations,
});
