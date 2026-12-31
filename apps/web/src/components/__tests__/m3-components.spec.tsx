import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/lib/auth-context';
import { UiProvider } from '@/lib/ui-context';
import { CopyField } from '../copy-field';
import { QuotaBar } from '../quota-bar';
import { SideSheet } from '../side-sheet';
import { SkeletonRow } from '../skeleton-row';
import { TopBar } from '../top-bar';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
  }),
  usePathname: () => '/overview',
  useSearchParams: () => new URLSearchParams(),
}));

function TestProviders({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={queryClient}>
      <UiProvider>
        <AuthProvider>{children}</AuthProvider>
      </UiProvider>
    </QueryClientProvider>
  );
}

describe('M3 Core Components', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('QuotaBar conveys thresholds (<70% success, 70-89% warning, >=90% error) via both color chip and percentage badge', () => {
    const { rerender } = render(<QuotaBar usedBytes={50} limitBytes={100} label="Plan" />);
    expect(screen.getByText('50%')).toBeDefined();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuetext')).toContain('Healthy');

    rerender(<QuotaBar usedBytes={80} limitBytes={100} label="Plan" />);
    expect(screen.getByText('80%')).toBeDefined();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuetext')).toContain('Near limit');

    rerender(<QuotaBar usedBytes={95} limitBytes={100} label="Plan" />);
    expect(screen.getByText('95%')).toBeDefined();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuetext')).toContain('Critical');
  });

  it('SideSheet closes when Escape key is pressed', () => {
    const onClose = vi.fn();
    render(
      <SideSheet open={true} onClose={onClose} title="Object Inspector">
        <div>Preview body</div>
      </SideSheet>,
    );

    expect(screen.getByText('Object Inspector')).toBeDefined();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('TopBar focuses global search input on Ctrl+K', () => {
    globalThis.fetch = vi.fn(async () => new Response('', { status: 401 })) as typeof fetch;

    render(
      <TestProviders>
        <TopBar />
      </TestProviders>,
    );

    const searchInput = screen.getByLabelText(
      'Search buckets, objects, or access keys...',
    ) as HTMLInputElement;
    expect(document.activeElement).not.toBe(searchInput);

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(document.activeElement).toBe(searchInput);
  });

  it('SkeletonRow renders exact 48px (h-12) row containers to prevent CLS', () => {
    const { container } = render(<SkeletonRow count={3} columns={4} />);
    const rows = container.querySelectorAll('.h-12');
    expect(rows).toHaveLength(3);
  });

  it('CopyField copies text via Clipboard API and updates accessible label', async () => {
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    render(<CopyField value="http://localhost:9000" label="S3 Endpoint" />);
    const copyButton = screen.getByRole('button', { name: 'Copy S3 Endpoint' });
    await act(async () => {
      fireEvent.click(copyButton);
    });

    expect(writeTextSpy).toHaveBeenCalledWith('http://localhost:9000');
    expect(screen.getByRole('button', { name: 'Copied S3 Endpoint' })).toBeDefined();
  });
});
