import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scheduledReplyDraft, parseScheduledReply } from '../../shared/scheduled-reply.ts';

for (const zone of ['Asia/Seoul', 'America/New_York']) {
  test(`반복 편집은 공개 문법으로 시각·잔여 횟수·종료 조건을 보존한다: ${zone}`, () => {
    const previous = process.env.TZ;
    process.env.TZ = zone;
    try {
      for (const at of ['2027-01-01T01:02:03.456Z', '2027-11-07T06:30:00.000Z']) {
        for (const repeat of [
          { every: '+1d', sent: 2 },
          { every: '+1d', count: 5, sent: 2 },
          { every: '+1d', until: '2028-01-01T00:00:00.000Z', sent: 2 },
        ]) {
          const draft = scheduledReplyDraft(at, '본문', repeat);
          assert.match(draft, /^#repeat \{\d{4}-/);
          assert.ok(!draft.includes('@'));
          assert.deepEqual(parseScheduledReply(draft, Date.parse('2026-12-24T00:00:00Z')), {
            text: '본문', at, repeat: {
              every: '+1d',
              ...('count' in repeat ? { count: 3 } : {}),
              ...('until' in repeat ? { until: repeat.until } : {}),
            },
          });
        }
      }
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
}

test('미합의 @ 반복 문법은 거부한다', () => {
  for (const spec of ['+1d@2027-01-01 09:00', '+1h:3@2027-01-01 09:00', '+1h:~2028-01-01 09:00@2027-01-01 09:00']) {
    assert.ok('error' in (parseScheduledReply(`#repeat {${spec}} 본문`, Date.parse('2026-12-24T00:00:00Z')) ?? {}));
  }
});


test('지난 반복 시각은 즉시 실행을 위해 원래 시작을 보존한다', () => {
  const at='2026-12-24T10:01:00.000Z';
  for (const elapsed of [0,1000,180000]) {
    const now=Date.parse(at)+elapsed;
    const draft=scheduledReplyDraft(at,'본문',{every:'+1m',count:5,sent:2});
    assert.deepEqual(parseScheduledReply(draft,now),{
      text:'본문',at,
      repeat:{every:'+1m',count:3},adjusted:true,
    });
  }
  const expired=scheduledReplyDraft(at,'본문',{every:'+1m',until:at,sent:0});
  assert.ok('error' in parseScheduledReply(expired,Date.parse(at)+1000)!);
});
