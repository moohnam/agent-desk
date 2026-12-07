// Parsing subset of https://github.com/micromark/micromark (micromark@4.0.3).
// See LICENSE and package.json upstream hashes. Grammar is unchanged. Local changes:
// - initialize/text.js compacts adjacent data tokens in one pass.
// - create-tokenizer.js uses persistent stack nodes for speculative snapshots.
// - parse/document accept an opt-in real container-depth admission limit.
// Kept as a workspace dependency so npm ci --ignore-scripts needs no patch hook.
export { parse } from './lib/parse.js';
export { preprocess } from './lib/preprocess.js';
export { postprocess } from './lib/postprocess.js';
