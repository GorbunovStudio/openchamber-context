/** What a piece of the context holds: text, and images or PDF files. */
export type Size = { chars: number; images: number };

export type TokenRatio = { charsPerToken: number; tokensPerImage: number };

/**
 * Measured on 2026-12-30 as the growth OpenCode sessions reported from one call to the next: 2.45 characters
 * per token for tool outputs on Claude Opus and Sonnet 5.5 and 5.6, 2.7 for prose; 4.0 on GPT 6.x.
 */
const CLAUDE_RATIO: TokenRatio = { charsPerToken: 2.5, tokensPerImage: 1500 };
const DEFAULT_RATIO: TokenRatio = { charsPerToken: 4, tokensPerImage: 750 };

/** By name, provider included: OpenChamber's Claude provider lists models such as `claude-agent/opus`. */
export const isClaude = (model: string | null) => /claude/i.test(model ?? '');

export const tokenRatio = (claude: boolean) => (claude ? CLAUDE_RATIO : DEFAULT_RATIO);

export const estimateTokens = ({ chars, images }: Size, ratio: TokenRatio) =>
  Math.ceil(chars / ratio.charsPerToken) + images * ratio.tokensPerImage;
