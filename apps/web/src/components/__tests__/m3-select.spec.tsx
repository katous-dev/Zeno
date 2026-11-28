import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { M3Dialog } from '@/features/buckets/m3-dialog';
import { M3Select, type M3SelectOption } from '../m3-select';

const SHORT_OPTIONS: M3SelectOption[] = [
  { value: 'read_write', label: 'Read & Write', description: 'Đọc và ghi đối tượng' },
  { value: 'read_only', label: 'Read Only', description: 'Chỉ đọc đối tượng' },
  { value: 'write_only', label: 'Write Only', disabled: true },
];

const LONG_OPTIONS: M3SelectOption[] = Array.from({ length: 8 }, (_, idx) => ({
  value: `bucket-${idx + 1}`,
  label: `u1a2b3c4-project-0${idx + 1}`,
  badge: idx % 2 === 0 ? 'Public' : 'Private',
}));

describe('M3Select Material Design 3 Dropdown', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens listbox on click, selects options by click and keyboard, and closes on Escape / outside pointerdown', () => {
    const onValueChange = vi.fn();
    render(
      <form>
        <label htmlFor="scope-select">Quyền hạn</label>
        <M3Select
          id="scope-select"
          name="scope"
          value="read_write"
          options={SHORT_OPTIONS}
          onValueChange={onValueChange}
        />
      </form>,
    );

    const trigger = screen.getByLabelText('Quyền hạn');
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect((document.querySelector('input[type="hidden"][name="scope"]') as HTMLInputElement)?.value).toBe(
      'read_write',
    );

    // Open dropdown -> short list has no search input
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('listbox')).toBeDefined();
    expect(screen.queryByRole('searchbox')).toBeNull();

    // Keyboard ArrowDown skips disabled items & Enter selects 'read_only'
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(onValueChange).toHaveBeenCalledWith('read_only');
    expect(screen.queryByRole('listbox')).toBeNull();

    // Reopen and close via Escape
    fireEvent.click(trigger);
    expect(screen.getByRole('listbox')).toBeDefined();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();

    // Reopen and close via outside pointerdown
    fireEvent.click(trigger);
    expect(screen.getByRole('listbox')).toBeDefined();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('auto-enables inline search when options.length > 6 and handles zero-match filter gracefully', () => {
    const onValueChange = vi.fn();
    render(
      <M3Select
        ariaLabel="Chọn Bucket"
        value="bucket-1"
        options={LONG_OPTIONS}
        onValueChange={onValueChange}
        mono={true}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Chọn Bucket' });
    fireEvent.click(trigger);

    const searchInput = screen.getByRole('searchbox', { name: 'Tìm kiếm lựa chọn' });
    fireEvent.change(searchInput, { target: { value: 'project-07' } });

    const filteredOptions = screen.getAllByRole('option');
    expect(filteredOptions).toHaveLength(1);
    fireEvent.click(filteredOptions[0] as HTMLElement);
    expect(onValueChange).toHaveBeenCalledWith('bucket-7');

    // Reopen and filter with non-matching query -> shows empty message without crashing keyboard nav
    fireEvent.click(trigger);
    const searchAgain = screen.getByRole('searchbox', { name: 'Tìm kiếm lựa chọn' });
    fireEvent.change(searchAgain, { target: { value: 'non-existent-xyz' } });
    expect(screen.getByText('Không tìm thấy lựa chọn phù hợp')).toBeDefined();
    fireEvent.keyDown(searchAgain, { key: 'ArrowDown' });
    fireEvent.keyDown(searchAgain, { key: 'Enter' });
    expect(onValueChange).toHaveBeenCalledTimes(1);
  });

  it('flips upward when near bottom of viewport and stays open when scrolling inside listbox', () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
    const onValueChange = vi.fn();

    render(
      <M3Select
        ariaLabel="Near bottom select"
        value="bucket-1"
        options={LONG_OPTIONS}
        onValueChange={onValueChange}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Near bottom select' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: 520,
      bottom: 564,
      left: 40,
      right: 280,
      width: 240,
      height: 44,
      x: 40,
      y: 520,
      toJSON: () => ({}),
    });

    fireEvent.click(trigger);
    const listbox = screen.getByRole('listbox');
    const menuContainer = listbox.closest('[data-m3-select-popover="true"]') as HTMLElement;
    expect(menuContainer).not.toBeNull();
    expect(menuContainer.style.bottom).not.toBe('');

    // Scrolling inside listbox must NOT close the menu
    fireEvent.scroll(listbox);
    expect(screen.getByRole('listbox')).toBeDefined();
  });

  it('pressing Escape while M3Select is open inside M3Dialog closes only the dropdown, not the dialog', () => {
    const onDialogClose = vi.fn();
    render(
      <M3Dialog open={true} onClose={onDialogClose} title="Tạo Access Key">
        <M3Select
          ariaLabel="Quyền hạn trong hộp thoại"
          value="read_write"
          options={SHORT_OPTIONS}
          onValueChange={vi.fn()}
        />
      </M3Dialog>,
    );

    const trigger = screen.getByRole('button', { name: 'Quyền hạn trong hộp thoại' });
    fireEvent.click(trigger);
    expect(screen.getByRole('listbox')).toBeDefined();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onDialogClose).not.toHaveBeenCalled();
  });

  it('highlights first non-disabled match when filtering search and portals outside <dialog> while staying inline inside <dialog>', () => {
    const onValueChange = vi.fn();
    const optionsWithLeadingDisabled: M3SelectOption[] = [
      { value: 'alpha-disabled', label: 'Alpha Disabled', disabled: true },
      { value: 'alpha-active', label: 'Alpha Active' },
      { value: 'beta-1', label: 'Beta 1' },
      { value: 'beta-2', label: 'Beta 2' },
      { value: 'beta-3', label: 'Beta 3' },
      { value: 'beta-4', label: 'Beta 4' },
      { value: 'beta-5', label: 'Beta 5' },
    ];

    render(
      <div className="overflow-hidden">
        <M3Select
          ariaLabel="Outside dialog select"
          value="beta-1"
          options={optionsWithLeadingDisabled}
          onValueChange={onValueChange}
        />
        <M3Dialog open={true} onClose={vi.fn()} title="Trong hộp thoại">
          <M3Select
            ariaLabel="Inside dialog select"
            value="read_write"
            options={SHORT_OPTIONS}
            onValueChange={vi.fn()}
          />
        </M3Dialog>
      </div>,
    );

    // 1. Outside <dialog>: popover portals to document.body AND search skips disabled index 0
    const outsideTrigger = screen.getByRole('button', { name: 'Outside dialog select' });
    fireEvent.click(outsideTrigger);
    const outsidePopover = document.body.querySelector('[data-m3-select-popover="true"]');
    expect(outsidePopover?.parentElement).toBe(document.body);

    const searchBox = screen.getByRole('searchbox', { name: 'Tìm kiếm lựa chọn' });
    fireEvent.change(searchBox, { target: { value: 'Alpha' } });
    fireEvent.keyDown(searchBox, { key: 'Enter' });
    expect(onValueChange).toHaveBeenCalledWith('alpha-active');

    // 2. Inside <dialog>: popover remains inside <dialog> top-layer subtree
    const insideTrigger = screen.getByRole('button', { name: 'Inside dialog select' });
    fireEvent.click(insideTrigger);
    const insidePopover = document.body.querySelector('[data-m3-select-popover="true"]');
    expect(insidePopover?.closest('dialog')).not.toBeNull();
  });
});
