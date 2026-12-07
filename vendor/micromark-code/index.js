// Parsing subset of https://github.com/micromark/micromark (micromark@4.0.3).
// See LICENSE. Grammar is unchanged. Local performance changes:
// - initialize/text.js compacts adjacent data tokens in one pass.
// - create-tokenizer.js uses persistent stack nodes for speculative snapshots.
//   Quote-prefix events used only for rendering are omitted (containers stay).
// Kept as a workspace dependency so npm ci --ignore-scripts needs no patch hook.
export { parse } from './lib/parse.js';
export { preprocess } from './lib/preprocess.js';
export { postprocess } from './lib/postprocess.js';
