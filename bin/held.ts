// Every Durable Object namespace of the Cloudflare account, with the Worker and class it belongs to: what tells the
// retired Worker from this code under the same name (ops/deployment.ts). None: Cloudflare could not be asked.
import { spawnSync } from "node:child_process";
import { array, json, object, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, getOr, none, option } from "../src/core/option.ts";
import type { Held } from "../ops/deployment.ts";
import { LISTED } from "../ops/deployment.ts";

const CF_MS = 60_000;
export const heldIn = (): Option<readonly Held[]> => {
  const ran = spawnSync("pnpm", ["exec", "cf", "durable-objects", "namespaces", "list", "--per-page", String(LISTED)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: CF_MS });
  return ran.status === 0 ? andThen(json(getOr(option(ran.stdout), "")), array(object({ script: str, class: str }))) : none;
};
