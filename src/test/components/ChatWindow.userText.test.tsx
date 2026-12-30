import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@faultmaven/copilot-ui/lib/api/case-service', () => ({
  caseApi: { getCaseUI: vi.fn().mockResolvedValue({ state: 'investigating' }) },
}));

import { ChatWindow } from '@faultmaven/copilot-ui/shared/ui/components/ChatWindow';
import type { ConversationItem } from '@faultmaven/copilot-ui/lib/optimistic';

const bubble = (item: Partial<ConversationItem>) => {
  const conversation = [
    { id: 'm1', timestamp: '2026-08-01T10:00:00Z', turn_number: 3, optimistic: false, ...item },
  ] as ConversationItem[];
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatWindow
        conversation={conversation}
        activeCase={null}
        loading={false}
        sessionId="session-1"
        onQuerySubmit={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return container.querySelector<HTMLElement>('[data-turn="3"]')!;
};

describe("ChatWindow — the user's own message", () => {
  it('sets code as code and keeps pasted output as typed', () => {
    const row = bubble({
      question: 'Each is under its own `$` line.\n# cat /etc/hosts\n  [ERROR] in __init__\n```\n$ ls\n  a\n```',
    });
    expect(row.querySelector('code')?.textContent).toBe('`$`');
    expect(row.querySelector('pre')?.textContent).toBe('$ ls\n  a');
    expect(row.querySelector('p')?.textContent).toBe(
      'Each is under its own `$` line.\n# cat /etc/hosts\n  [ERROR] in __init__',
    );
    expect(row.querySelector('h1, strong')).toBeNull();
  });

  it('keeps the attachment chip and the failed state', () => {
    const row = bubble({
      question: 'here is the log',
      failed: true,
      attachments: [
        { file_id: 'f1', filename: 'app.log', file_size: 512, upload_source: 'text_paste' },
      ] as unknown as ConversationItem['attachments'],
    });
    expect(row.querySelector('[data-attachment-origin="text_paste"]')?.textContent).toContain('app.log');
    expect(row.querySelector('.border-fm-critical-border')).not.toBeNull();
    expect(row.textContent).toContain('Failed');
  });
});
