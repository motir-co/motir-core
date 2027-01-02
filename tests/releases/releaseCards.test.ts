// MOTIR-13913 — which parents follow moved cards to To Do: the cases a stored project
// reaches only through a plan or an unusual workflow.
import { expect, it } from 'vitest';
import type { StatusCategoryDto } from '@/lib/dto/workflows';
import {
  parentsFollowingToToDo,
  todoStatusKey,
  type ParentAbove,
} from '@/lib/releases/releaseCards';

const STATUSES: { key: string; category: StatusCategoryDto }[] = [
  { key: 'backlog', category: 'todo' },
  { key: 'doing', category: 'in_progress' },
  { key: 'in_review', category: 'in_progress' },
  { key: 'shipped', category: 'done' },
];
const parent = (id: string, over: Partial<ParentAbove> = {}): ParentAbove => ({
  id,
  parentId: null,
  status: 'doing',
  obsolescence: null,
  planHeld: false,
  children: [{ id: 'moved', status: 'doing' }],
  ...over,
});
const following = (parents: ParentAbove[], statuses = STATUSES) =>
  parentsFollowingToToDo(['moved'], parents, statuses);

it("finds the project's own to-do status", () => {
  expect(todoStatusKey(STATUSES)).toBe('backlog');
  expect(following([parent('p')])).toEqual(['p']);
});

it('goes up level by level, whatever order the parents come in', () => {
  const top = parent('top', { children: [{ id: 'mid', status: 'doing' }] });
  const mid = parent('mid', { parentId: 'top' });
  expect(following([top, mid])).toEqual(['mid', 'top']);
});

it('stops at a parent that something still keeps started', () => {
  const top = parent('top', {
    status: 'in_review',
    children: [
      { id: 'mid', status: 'in_review' },
      { id: 'other', status: 'shipped' },
    ],
  });
  const mid = parent('mid', {
    parentId: 'top',
    status: 'in_review',
    children: [
      { id: 'moved', status: 'in_review' },
      { id: 'sibling', status: 'doing' },
      { id: 'lost', status: 'a status the workflow no longer has' },
    ],
  });
  expect(following([mid, top])).toEqual([]);
});

it('leaves a parent that an undecided plan holds', () => {
  expect(following([parent('p', { planHeld: true })])).toEqual([]);
});

it('names no parent without a changed child, or in a workflow with no to-do status', () => {
  expect(following([parent('p', { children: [{ id: 'other', status: 'doing' }] })])).toEqual([]);
  expect(following([parent('p')], STATUSES.slice(1))).toEqual([]);
});
