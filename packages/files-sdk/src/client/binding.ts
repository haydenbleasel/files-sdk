// Shared by the Vue and Svelte bindings, which read their options once, when
// the composable or the stores are created. (React's change with each render,
// so it builds its own client.) Internal: not re-exported from
// `files-sdk/client`.

import { createFilesClient } from "./files-client.js";
import type { FilesClient, FilesClientConfig } from "./types.js";

/** The client a query (`useList`, `useFile`, `useSearch`) reads through. */
export const createQueryClient = (config?: FilesClientConfig): FilesClient =>
  createFilesClient({
    endpoint: config?.endpoint,
    fetchImpl: config?.fetchImpl,
    headers: config?.headers,
    transport: config?.transport,
  });
