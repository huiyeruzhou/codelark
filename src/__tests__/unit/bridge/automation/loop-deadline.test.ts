import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { formatLoopDeadline, parseLoopDeadline } from '../../../../bridge/automation/loop-deadline.js';

it('uses Beijing time independently of the host timezone and preserves a multiline prompt', () => {
  const parsed = parseLoopDeadline('2026.12.06-07:00:00 继续检查\n确认额度');
  assert.deepEqual(parsed, { until: '2026-12-05T23:00:00.000Z', timeZone: 'Asia/Shanghai', prompt: '继续检查\n确认额度' });
  assert.equal(formatLoopDeadline(parsed), '2026年12月6日 07:00（北京时间）');
});

for (const [zone, expected] of [
  ['UTC', '2026-12-06T07:00:00.000Z'], ['UTC+08:00', '2026-12-05T23:00:00.000Z'],
  ['UTC-03:30', '2026-12-06T10:30:00.000Z'], ['Asia/Kolkata', '2026-12-06T01:30:00.000Z'],
  ['America/New_York', '2026-12-06T12:00:00.000Z'], ['--tz Europe/London', '2026-12-06T07:00:00.000Z'],
  ['asia/tokyo', '2026-12-05T22:00:00.000Z'],
]) it(`accepts explicit timezone ${zone}`, () => {
  const parsed = parseLoopDeadline(`2026.12.06-07:00:00 ${zone} keep going\nnext line`);
  assert.equal(parsed.until, expected);
  assert.equal(parsed.prompt, 'keep going\nnext line');
  assert.match(formatLoopDeadline(parsed), /^2026年12月6日 \d{2}:\d{2}（北京时间）$/);
});

for (const [suffix, expected, display] of [
  ['+0', '2026-12-06T00:00:00.000Z', '2026年12月6日 08:00'], ['+8', '2026-12-05T16:00:00.000Z', '2026年12月6日 00:00'],
  ['-5', '2026-12-06T05:00:00.000Z', '2026年12月6日 13:00'], ['+5:30', '2026-12-05T18:30:00.000Z', '2026年12月6日 02:30'],
  ['-3:30', '2026-12-06T03:30:00.000Z', '2026年12月6日 11:30'], ['+14', '2026-12-05T10:00:00.000Z', '2026年12月5日 18:00'],
]) it(`accepts adjacent ${suffix} and preserves the following prompt`, () => {
  const parsed = parseLoopDeadline(`2026.12.06-00:00:00${suffix} 继续检查\n确认额度`);
  assert.equal(parsed.until, expected);
  assert.equal(parsed.prompt, '继续检查\n确认额度');
  assert.equal(formatLoopDeadline(parsed), `${display}（北京时间）`);
  assert.equal(parseLoopDeadline(`2026.12.06-00:00:00${suffix}`).prompt, '');
});

it('shows the requested UTC cutoff in readable Beijing time and retains nonzero seconds', () => {
  assert.equal(formatLoopDeadline(parseLoopDeadline('2026.12.01-00:00:00+0')), '2026年12月1日 08:00（北京时间）');
  assert.equal(formatLoopDeadline(parseLoopDeadline('2026.12.01-23:59:59+0')), '2026年12月2日 07:59:59（北京时间）');
});

for (const input of [
  '2026-12-06T07:00:00', '2026.2.06-07:00:00', '2026.02.29-07:00:00', '2026.04.31-07:00:00',
  '2026.12.06-24:00:00', '2026.12.06-07:60:00', '2026.12.06-07:00:60', '0000.12.06-07:00:00',
  '2026.12.06-07:00:00 UTC+08:60', '2026.12.06-07:00:00 UTC+14:01',
  '2026.12.06-07:00:00 UTC+8', '2026.12.06-07:00:00 Asia/Typo',
  '2026.12.06-07:00:00 --tz', '2026.03.08-02:30:00 America/New_York', '2026.11.01-01:30:00 America/New_York',
  '2026.12.06-00:00:00+15', '2026.12.06-00:00:00-14:01', '2026.12.06-00:00:00+8:60',
  '2026.12.06-00:00:00+8:3', '2026.12.06-00:00:00+', '2026.12.06-00:00:00+0继续',
]) it(`rejects invalid or ambiguous cutoff ${input}`, () => assert.throws(() => parseLoopDeadline(input)));

it('accepts leap days and an explicit offset for a repeated daylight-saving time', () => {
  assert.equal(parseLoopDeadline('2028.02.29-00:00:00').until, '2028-02-28T16:00:00.000Z');
  assert.equal(parseLoopDeadline('2026.11.01-01:30:00 UTC-04:00').until, '2026-11-01T05:30:00.000Z');
  assert.equal(parseLoopDeadline('2026.07.06-07:00:00 America/New_York').until, '2026-07-06T11:00:00.000Z');
});
