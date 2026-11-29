import { BadRequestException } from '@nestjs/common';

export const CONTENT_LANGUAGES = ['EN', 'OM', 'AM'] as const;
export type ContentLanguageCode = (typeof CONTENT_LANGUAGES)[number];

export function contentLanguage(value?: string | null): ContentLanguageCode {
  const normalized = String(value ?? 'EN').trim().toUpperCase();
  if ((CONTENT_LANGUAGES as readonly string[]).includes(normalized))
    return normalized as ContentLanguageCode;
  throw new BadRequestException('Unsupported content language');
}

export function translated<T extends { language: string }>(
  rows: T[],
  requested: ContentLanguageCode,
) {
  return rows.find((row) => row.language === requested) ??
    rows.find((row) => row.language === 'EN');
}
