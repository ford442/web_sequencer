import { test, expect } from '@playwright/test';

// THROWAWAY (#1816): shows that one failing test in one shard turns "E2E summary" red.
// It fails only in WebKit, and only on pull-request runs of this branch, so it passes on
// main and on every other branch even if it is merged by mistake. Reverted next commit.
test('red-shard proof (throwaway)', ({ browserName }) => {
  const proving = browserName === 'webkit' && process.env.GITHUB_HEAD_REF === 'claude/gracious-dijkstra-1o4p82';
  expect(proving, 'deliberate failure, proving the summary job goes red').toBe(false);
});
