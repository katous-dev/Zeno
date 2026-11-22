# M3 Dropdown & Instant Navigation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace all 11 native OS `<select>` elements with a zero-dependency Material Design 3 `<M3Select />` dropdown and eliminate navigation lag by unifying the authenticated `(portal)`/`(admin)` layout shell and prefetching routes/queries on hover.

**Architecture:** Build one accessible `<M3Select />` component rendering its floating `role="listbox"` menu inline with `position: fixed` viewport coordinates (so it layers cleanly inside HTML5 `<dialog>` top-layer modals without portal z-index clipping), migrate all 11 `<select>` call sites, unify `/system`, `/tenants`, and `/audit-logs` into `(portal)` so `AppShell` never unmounts across menu clicks, and prefetch TanStack Query caches on sidebar link / pagination hover.

**Tech Stack:** Next.js 15 App Router, React 19, TypeScript Strict, Tailwind CSS (M3 CSS tokens), Lucide Icons, TanStack Query v5, Vitest + Testing Library, Playwright.

**Spec:** `docs/superpowers/specs/2026-11-22-m3-dropdown-and-instant-navigation-design.md`

## Global Constraints

- Zero new npm dependencies in `apps/web/package.json`.
- Zero native `<select>` elements remaining in `apps/web/src` after Task 2.
- Do not render `<M3Select />` listbox via `createPortal(..., document.body)` — render inline with `position: fixed` coordinates from `getBoundingClientRect()` so options appear above HTML5 `<dialog>.showModal()` backdrops.
- Preserve exact public URLs (`/system`, `/tenants`, `/audit-logs`, `/overview`, `/buckets`, `/browser`, `/access-keys`, `/guide`) and `super_admin` route guard behavior.
- Note: avoid running `next build` while a live `next dev` server owns `apps/web/.next` unless testing isolated builds; run `biome lint`, `next typegen && tsc --noEmit`, and `vitest run` on every task.

## Review Focus

1. **Dropdown inside `<dialog>` near bottom of short viewport:** Menu flips above the trigger (`bottom` anchored) when available space below `< 220px` and caps `max-height` so options stay scrollable on screen.
2. **Scrolling inside searchable dropdown list vs scrolling the page behind it:** Scrolling inside `[role="listbox"]` must NOT close the dropdown, while scrolling an ancestor container (`main`) updates or closes the floating menu cleanly.
3. **Empty search match in searchable `<M3Select />`:** Typing a filter string with zero matching options displays `"Không tìm thấy lựa chọn phù hợp"` without crashing `ArrowUp`/`ArrowDown`/`Enter`.
4. **Non-admin user navigating directly to `/system`, `/tenants`, or `/audit-logs` after layout unification:** `AppShell` / `PortalLayout` immediately enforces `requireAdmin` for admin pathnames, redirecting non-`super_admin` users to `/overview` without flashing admin content.
5. **Rapid page-Next clicks while next cursor page is already in-flight:** `onHoverNextServerPage` / `onLoadNextServerPage` guards against duplicate `fetchNextPage()` calls when `isFetchingNextPage` is true.

---

### Task 1: `<M3Select />` Zero-Dependency M3 Dropdown Component

**Files:**
- Create: `apps/web/src/components/m3-select.tsx`
- Test: `apps/web/src/components/__tests__/m3-select.spec.tsx`

**Interfaces:**
- Produces:
  ```ts
  export interface M3SelectOption<V extends string = string> {
    value: V;
    label: string;
    description?: string;
    badge?: string;
    disabled?: boolean;
  }

  export interface M3SelectProps<V extends string = string> {
    id?: string;
    name?: string;
    value: V;
    options: readonly M3SelectOption<V>[];
    onValueChange: (value: V) => void;
    ariaLabel?: string;
    placeholder?: string;
    searchable?: boolean;
    searchPlaceholder?: string;
    disabled?: boolean;
    mono?: boolean;
    size?: 'sm' | 'md';
    className?: string;
  }

  export function M3Select<V extends string = string>(props: M3SelectProps<V>): JSX.Element;
  ```

- [ ] **Step 1: Write the failing unit tests in `apps/web/src/components/__tests__/m3-select.spec.tsx`**
  Cover: (a) trigger `aria-haspopup="listbox"` / `aria-expanded`, selecting an option via click and keyboard (`ArrowDown`, `Enter`, `Escape`); (b) inline search input auto-enabled when `options.length > 6` + empty-filter state (`"Không tìm thấy lựa chọn phù hợp"`); (c) upward flip positioning when trigger `getBoundingClientRect().bottom` is within `120px` of `window.innerHeight` and keeping menu open when scrolling inside `[role="listbox"]`.

- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm --filter @rustfs-cloud/web test src/components/__tests__/m3-select.spec.tsx`
  Expected: FAIL (`Cannot find module '../m3-select'`)

- [ ] **Step 3: Implement `M3Select` in `apps/web/src/components/m3-select.tsx`**
  Style with M3 tokens (`--md-surface-high` / `--md-card`, `--md-primary-container` on active/selected option, `Check` icon on selected row, `ChevronDown` rotating `180deg` when open, `position: fixed` `z-50` popover computed from trigger rect with upward flip when space below `< 220px`, hidden `<input type="hidden" name={name} value={value} />` when `name` is set).

- [ ] **Step 4: Run test, typecheck, and lint to verify it passes**
  Run: `pnpm --filter @rustfs-cloud/web test src/components/__tests__/m3-select.spec.tsx && pnpm --filter @rustfs-cloud/web typecheck && pnpm --filter @rustfs-cloud/web lint`
  Expected: PASS (`0` errors)

- [ ] **Step 5: Commit**
  ```bash
  git add apps/web/src/components/m3-select.tsx apps/web/src/components/__tests__/m3-select.spec.tsx
  git commit -m "feat(web): add zero-dependency Material Design 3 M3Select dropdown component"
  ```

---

### Task 2: Migrate All 11 Native `<select>` Call Sites & Sync Tests

**Files:**
- Modify: `apps/web/src/components/table-pagination.tsx`
- Modify: `apps/web/src/features/admin/audit-logs-screen.tsx`
- Modify: `apps/web/src/features/guide/guide-screen.tsx`
- Modify: `apps/web/src/features/objects/object-table.tsx`
- Modify: `apps/web/src/features/buckets/create-bucket-modal.tsx`
- Modify: `apps/web/src/features/buckets/bucket-quota-modal.tsx`
- Modify: `apps/web/src/features/access-keys/create-key-modal.tsx`
- Modify: `apps/web/src/features/admin/tenant-quota-modal.tsx`
- Test: `apps/web/src/components/__tests__/pagination-and-guide.spec.tsx`
- Test: `apps/web/src/features/buckets/__tests__/buckets-ui.spec.tsx`
- Test: `apps/web/src/features/access-keys/__tests__/access-keys-ui.spec.tsx`
- Test: `e2e/mvp-acceptance.spec.ts`

**Interfaces:**
- Consumes: `M3Select`, `M3SelectOption` from `@/components/m3-select`

- [ ] **Step 1: Update dropdown interaction assertions in `pagination-and-guide.spec.tsx`, `buckets-ui.spec.tsx`, `access-keys-ui.spec.tsx`, and `e2e/mvp-acceptance.spec.ts`**
  Replace `fireEvent.change(selectEl, ...)` / `.selectOption(...)` with clicking the `M3Select` trigger button (`#table-page-size-select`, `#audit-action-filter`, `#tenant-plan-select`, `#create-key-scope`, `#create-key-bucket`, unit selectors) and clicking `getByRole('option', { name: ... })`.

- [ ] **Step 2: Run web tests to verify they fail before migrating call sites**
  Run: `pnpm --filter @rustfs-cloud/web test`
  Expected: FAIL on updated `role="option"` interactions

- [ ] **Step 3: Replace all 11 `<select>` elements with `<M3Select />`**
  Preserve exact `id`, accessible `<label htmlFor={id}>` / `ariaLabel`, `mono` styling on technical identifiers (`bucket`, `action`, `pageSize`, `GB/MB`), and `searchable={true}` on `audit-action-filter` + automatic search when `buckets.length > 6`.

- [ ] **Step 4: Verify zero `<select>` remain and run web tests, typecheck, and lint**
  Run: `git grep "<select" apps/web/src` (expect no matches) and `pnpm --filter @rustfs-cloud/web test && pnpm --filter @rustfs-cloud/web typecheck && pnpm --filter @rustfs-cloud/web lint`
  Expected: PASS (`0` `<select>` matches, all web tests green)

- [ ] **Step 5: Commit**
  ```bash
  git add apps/web/src e2e/mvp-acceptance.spec.ts
  git commit -m "feat(web): replace all native select elements with M3Select across screens and modals"
  ```

---

### Task 3: Unified Shell Layout, Hover Route/Query Prefetch & Cursor Prefetch

**Files:**
- Move: `apps/web/src/app/(admin)/system/page.tsx` -> `apps/web/src/app/(portal)/system/page.tsx`
- Move: `apps/web/src/app/(admin)/tenants/page.tsx` -> `apps/web/src/app/(portal)/tenants/page.tsx`
- Move: `apps/web/src/app/(admin)/audit-logs/page.tsx` -> `apps/web/src/app/(portal)/audit-logs/page.tsx`
- Delete: `apps/web/src/app/(admin)/layout.tsx`
- Create: `apps/web/src/app/(portal)/loading.tsx`
- Modify: `apps/web/src/app/(portal)/layout.tsx`
- Modify: `apps/web/src/components/app-shell.tsx`
- Modify: `apps/web/src/components/table-pagination.tsx`
- Modify: `apps/web/src/features/admin/tenants-screen.tsx`
- Modify: `apps/web/src/features/admin/audit-logs-screen.tsx`
- Test: `apps/web/src/components/__tests__/pagination-and-guide.spec.tsx`
- Test: `apps/web/src/features/access-keys/__tests__/access-keys-ui.spec.tsx`

**Interfaces:**
- Consumes: `QueryClient` via `useQueryClient()` from `@tanstack/react-query`
- Produces:
  - `isAdminPathname(pathname: string | null): boolean` (`/system`, `/tenants`, `/audit-logs`) enforced inside `PortalLayout` / `AppShell`.
  - Optional `onPrefetchNextServerPage?: () => void` prop on `TablePagination` triggered on `onMouseEnter` / `onFocus` of the `Trang sau` button.

- [ ] **Step 1: Write failing tests in `pagination-and-guide.spec.tsx` & update import paths in `access-keys-ui.spec.tsx`**
  Test that: (a) non-`super_admin` visiting `/tenants` under `PortalLayout` redirects to `/overview` without rendering admin content; (b) hovering a sidebar link in `AppShell` prefetches its API query key (`['/api/buckets']` on `/buckets`, `['/api/admin/system']` on `/system`); (c) hovering `Trang sau` on `TablePagination` triggers `onPrefetchNextServerPage` once when `hasMoreServerPages` is true and not already fetching.

- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm --filter @rustfs-cloud/web test src/components/__tests__/pagination-and-guide.spec.tsx`
  Expected: FAIL

- [ ] **Step 3: Unify `(admin)` routes into `(portal)`, add `(portal)/loading.tsx`, and wire hover/focus prefetching**
  - Move `system`, `tenants`, `audit-logs` pages into `apps/web/src/app/(portal)/` and delete `apps/web/src/app/(admin)/`.
  - In `PortalLayout`, compute `requireAdmin = isAdminPathname(pathname)` and pass to `AppShell`.
  - Add `apps/web/src/app/(portal)/loading.tsx` rendering an immediate lightweight M3 card `SkeletonRow` so first-compile dev transitions respond at `0ms`.
  - In `AppShell`, add `prefetchForHref(href)` on `onMouseEnter` and `onFocus` of nav `<Link>`s (`router.prefetch(href)` + `queryClient.prefetchQuery` for `/overview`, `/buckets`, `/access-keys`, `/system`, and `queryClient.prefetchInfiniteQuery` for `/tenants` & `/audit-logs` when `user.role === 'super_admin'`).
  - In `TablePagination`, call `onPrefetchNextServerPage?.()` on `onMouseEnter` / `onFocus` of `Trang sau` when `canGoNextServer && !isLoadingNextPage`, wired in `TenantsScreen` and `AuditLogsScreen` (`if (hasNextPage && !isFetchingNextPage) void fetchNextPage()` without advancing `currentPage` until clicked).

- [ ] **Step 4: Run full monorepo lint, typecheck, and unit tests**
  Run: `pnpm lint && pnpm typecheck && pnpm test`
  Expected: PASS (`0` errors across `shared`, `api`, `web`)

- [ ] **Step 5: Commit**
  ```bash
  git add apps/web
  git commit -m "perf(web): unify portal/admin shell layout and prefetch routes and cursor pages on hover"
  ```
