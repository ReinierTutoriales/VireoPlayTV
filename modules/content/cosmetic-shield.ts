import { createDocumentStylesheet, type DocumentStylesheet } from '../../core/runtime/document-stylesheet.js';

const COSMETIC_STYLE_ID = 'vireoplay-cosmetic-shield';

/**
 * Native-CSS cosmetic shield for FluxShield.
 * - Single source of truth: applies only the page selectors the Rust engine returns
 *   (`url_cosmetic_resources`); an empty or excepted list hides nothing.
 * - One stylesheet, rewritten only when the selector list changes; no observer or timer.
 */
export class CosmeticShield {
  private sheet: DocumentStylesheet | null = null;
  private selectors: readonly string[] = [];
  private lastAppliedSignature = '';
  private enabled = false;

  public constructor(private readonly doc: Document | null) {}

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) {
      return;
    }
    this.enabled = enabled;
    if (enabled) {
      this.applyStylesheet();
    } else {
      this.removeStylesheet();
    }
  }

  public setSelectors(selectors: readonly string[]): void {
    this.selectors = [...new Set(selectors.map((s) => s.trim()).filter(isSafeCssSelector))];
    if (this.enabled) {
      this.applyStylesheet();
    }
  }

  public getActiveSelectors(): readonly string[] {
    return this.enabled ? this.selectors : [];
  }

  public dispose(): void {
    this.enabled = false;
    this.selectors = [];
    this.removeStylesheet();
  }

  private applyStylesheet(): void {
    if (!this.doc?.head) {
      return;
    }
    const combined = this.getActiveSelectors();
    if (combined.length === 0) {
      this.removeStylesheet();
      return;
    }
    const signature = combined.join('\n');
    if (signature === this.lastAppliedSignature && this.sheet) {
      return;
    }
    this.sheet ??= createDocumentStylesheet(this.doc, COSMETIC_STYLE_ID);
    if (!this.sheet) {
      return;
    }
    // One rule each: a selector the engine cannot read then drops only itself.
    this.sheet.replace(combined.map((selector) => `${selector}{display:none!important}`).join('\n'));
    this.lastAppliedSignature = signature;
  }

  private removeStylesheet(): void {
    this.sheet?.remove();
    this.sheet = null;
    this.lastAppliedSignature = '';
  }
}

function isSafeCssSelector(trimmed: string): boolean {
  if (
    trimmed.length === 0 ||
    trimmed.length > 256 ||
    trimmed.includes('{') ||
    trimmed.includes('}') ||
    trimmed.includes('<') ||
    trimmed.includes(';') ||
    trimmed.includes('/*') ||
    trimmed.endsWith('\\') ||
    trimmed.includes('\n') ||
    trimmed.includes('\r')
  ) {
    return false;
  }
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
    try {
      return CSS.supports(`selector(${trimmed})`);
    } catch {
      return false;
    }
  }
  return true;
}
