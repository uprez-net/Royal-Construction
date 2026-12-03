import { get, put } from "@vercel/blob";

import type { BlobPutPort } from "../domain/recordings.js";
import { reportExternalError } from "./report.js";

// Vercel Blob, for owner-call recordings: the store the app keeps call
// recordings in, so its Agent calls page plays what this service stored.
//
// BLOB_READ_WRITE_TOKEN here is that store's token: the app's
// BLOB_PRIVATE_READ_WRITE_TOKEN when it has a separate recordings store, its
// BLOB_READ_WRITE_TOKEN otherwise. Private: a stored URL alone opens nothing.
// The service reads back only what it stored (to transcribe it).

export type RecordingStore = {
  readonly put: BlobPutPort;
  /** The stored bytes, or null when the object is gone. */
  readonly read: (url: string) => Promise<{
    readonly bytes: Uint8Array;
    readonly contentType: string;
  } | null>;
};

export function vercelRecordingStore(token: string): RecordingStore {
  return {
    put: async (input) => {
      try {
        const stored = await put(input.pathname, Buffer.from(input.body), {
          access: "private",
          addRandomSuffix: false,
          allowOverwrite: input.allowOverwrite,
          contentType: input.contentType,
          token,
        });
        return { url: stored.url };
      } catch (error) {
        reportExternalError("blob", "put", error);
        throw error;
      }
    },
    read: async (url) => {
      try {
        const result = await get(url, {
          access: "private",
          token,
          useCache: false,
        });
        if (!result || result.statusCode !== 200) return null;
        const bytes = new Uint8Array(
          await new Response(result.stream).arrayBuffer(),
        );
        return { bytes, contentType: result.blob.contentType };
      } catch (error) {
        reportExternalError("blob", "get", error);
        throw error;
      }
    },
  };
}
