import { describe, it, expect } from '@jest/globals';
import { fileNameFromUrl, sanitizeFileName } from '../fileName';

describe('sanitizeFileName', () => {
  it('strips traversal sequences, path separators, and control chars', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('etc_passwd');
    expect(sanitizeFileName('a\\b\\c.pdf')).toBe('a_b_c.pdf');
    expect(sanitizeFileName('..hidden')).toBe('hidden');
    expect(sanitizeFileName('bad\u0000name.txt')).toBe('badname.txt');
    expect(sanitizeFileName('')).toBe('download');
  });
});

describe('fileNameFromUrl', () => {
  it('takes the last path segment', () => {
    expect(fileNameFromUrl('https://unidorm.inuappcenter.kr/files/report.pdf')).toBe('report.pdf');
  });

  it('sanitizes percent-encoded path traversal segments', () => {
    expect(fileNameFromUrl('https://unidorm.inuappcenter.kr/files/..%2F..%2Fsecret.pdf')).toBe('secret.pdf');
  });

  it('ignores the query string', () => {
    expect(fileNameFromUrl('https://x.kr/a/b/notice.hwp?token=abc')).toBe('notice.hwp');
  });

  it('decodes percent-encoded names', () => {
    expect(fileNameFromUrl('https://x.kr/files/%EA%B3%B5%EC%A7%80.pdf')).toBe('공지.pdf');
  });

  it('falls back when there is no path segment', () => {
    expect(fileNameFromUrl('https://x.kr/')).toBe('download');
    expect(fileNameFromUrl('https://x.kr')).toBe('download');
  });

  it('uses the provided fallback', () => {
    expect(fileNameFromUrl('https://x.kr/', 'file.bin')).toBe('file.bin');
  });

  it('falls back for malformed URLs', () => {
    expect(fileNameFromUrl('not a url')).toBe('download');
  });
});
