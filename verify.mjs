#!/usr/bin/env node
/**
 * Checks that a copy of the program carries the maker's signature, the same way the program checks an update:
 *
 *   node verify.mjs agnozia-runner.mjs latest.json
 *
 * latest.json is https://www.agnozia.app/runner/latest.json. The key is in PUBLIC_KEY.txt next to this file.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const [file = "agnozia-runner.mjs", manifest = "latest.json", keyFile = new URL("./PUBLIC_KEY.txt", import.meta.url)] = process.argv.slice(2);
const key = readFileSync(keyFile, "utf8").trim(), m = JSON.parse(readFileSync(manifest, "utf8")), bytes = readFileSync(file);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const ok = /^\d+\.\d+\.\d+$/.test(m.version ?? "") && sha256 === m.sha256
  && verify(null, Buffer.from(`agnozia-runner ${m.version} ${sha256}`), createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), Buffer.from(String(m.signature), "base64"));
const inFile = /^export const VERSION = "(\d+\.\d+\.\d+)";$/m.exec(bytes.toString("utf8"))?.[1];
if (!ok) { console.error(`Not signed by the maker: ${file} (sha256 ${sha256}) does not match ${manifest}.`); process.exit(1); }
if (inFile !== m.version) { console.error(`The signature is for version ${m.version}, but the file says ${inFile}.`); process.exit(1); }
console.log(`Signed by the maker: version ${m.version}, sha256 ${sha256}.`);
