import type { SourceCitation } from './sources.js';

export interface PersonName {
  sources?: SourceCitation[];
  /** Verbatim NAME value, e.g. "John /Whitaker/". Never dropped. */
  raw: string;
  given?: string;
  surname?: string;
  /** Display form. */
  full: string;
  /** The first NAME is primary; others are variants. */
  isPrimary: boolean;
}
