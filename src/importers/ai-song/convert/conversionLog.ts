/** What a conversion reports besides the song. */
export class ConversionLog {
  readonly warnings: string[] = [];
  /** `warnings[i]` is about the input at `warningFields[i]` (strict mode reports it). */
  readonly warningFields: string[] = [];
  readonly mappedParams: Array<{ source: string; target: string; value: unknown }> = [];

  /** Record a recoverable problem with the input at `field`. */
  warn(field: string, message: string): void {
    this.warnings.push(message);
    this.warningFields.push(field);
  }
}
