/**
 * `HF_TOKEN=... mise run bench:fetch-online-mind2web`: downloads the Online-Mind2Web task file
 * at the revision the selection was drawn from, checks it is that exact file, and saves it where
 * the benchmark reads it (`.quiet/evaluations/datasets/`, outside git). The dataset is gated:
 * accept its conditions on Hugging Face with the account the token belongs to. The token is
 * sent to Hugging Face only and never printed or stored.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DEFAULT_DATASET_PATH, gitBlobId, readSelection } from "./dataset";

const selection = await readSelection();
const token = process.env.HF_TOKEN;
if (!token)
  throw new Error(
    `Set HF_TOKEN to a Hugging Face read token whose account accepted the conditions at ${selection.source.url}.`,
  );
const url = `https://huggingface.co/datasets/${selection.source.dataset}/resolve/${selection.source.revision}/${selection.source.file}`;
const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
if (!response.ok)
  throw new Error(
    `Hugging Face answered ${response.status} for ${url}. Accept the dataset's conditions at ${selection.source.url} with the token's account.`,
  );
const bytes = new Uint8Array(await response.arrayBuffer());
const blob = gitBlobId(bytes);
if (blob !== selection.source.gitBlob)
  throw new Error(`Downloaded file has git blob ${blob}, not ${selection.source.gitBlob}.`);
await mkdir(dirname(DEFAULT_DATASET_PATH), { recursive: true, mode: 0o700 });
await writeFile(DEFAULT_DATASET_PATH, bytes, { mode: 0o600 });
console.log(`Saved ${selection.source.file} (git blob ${blob}) to ${DEFAULT_DATASET_PATH}.`);
