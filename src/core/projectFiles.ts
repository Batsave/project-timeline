/** The extension's own data must not count as project work. */
export function isTimelineDataFile(filePath: string): boolean {
  return /(^|[\\/])\.project-timeline([\\/]|$)/i.test(filePath);
}
