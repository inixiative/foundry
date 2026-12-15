export {
  type BranchCommit,
  branchCommits,
  type CheckoutPlace,
  checkoutPlace,
  containingPath,
  findByBranch,
  findByPath,
  type GitWorktree,
  getCurrentBranch,
  gitContext,
  listWorktrees,
  recreateWorktree,
  releaseWorktree,
  squashMergedInto,
  type WorktreeMode,
  worktreeMode,
  worktreeSlot,
} from './worktree';
export {
  captureWorktreeCheckpoint,
  WORKTREE_CHECKPOINT_PHASE,
  type WorktreeCheckpoint,
} from './worktree-checkpoint';
