import { describe, it, expect } from '@jest/globals';
import { resolveGradeShareIntent } from '../gradeShareIntent';

describe('resolveGradeShareIntent', () => {
  it('returns null for all inputs because the legacy /timetable/calculator route does not exist in UNIDorm-web', () => {
    expect(resolveGradeShareIntent({})).toBeNull();
    expect(resolveGradeShareIntent({ text: null })).toBeNull();
    expect(resolveGradeShareIntent({ text: undefined })).toBeNull();
    expect(resolveGradeShareIntent({ text: '   \n\t  ' })).toBeNull();
    expect(resolveGradeShareIntent({ text: '운영체제 / IAA6018\t3\tB+\t전공핵심' })).toBeNull();
    expect(resolveGradeShareIntent({ text: 'a'.repeat(50_000) })).toBeNull();
  });
});
