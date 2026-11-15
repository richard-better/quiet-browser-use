/** Workerd supports manual redirects but rejects the standard error mode. */
export function cloudflareFetch(fetcher: typeof fetch = fetch.bind(globalThis)): typeof fetch {
  return Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
      const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
      if (redirect !== "error") return fetcher(input, init);
      const response = await fetcher(input, { ...init, redirect: "manual" });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        throw new TypeError("Redirect rejected by request policy.");
      }
      return response;
    },
    { preconnect: fetcher.preconnect },
  );
}
