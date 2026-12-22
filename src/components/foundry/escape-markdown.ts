/** Text that comes from outside, such as a file name, as `Markdown` content that shows it as it is. */
export const escapeMarkdown = (text: string): string => text.replace(/[\\`*_~[\]()#>|-]/g, '\\$&');
