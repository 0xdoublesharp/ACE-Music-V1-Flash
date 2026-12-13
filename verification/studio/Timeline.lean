import Std

/- A discrete, half-open section edit on the 48 kHz timeline. The replacement
   starts at input frame zero. The call site checks it has at least b-a frames. -/
namespace Timeline

def overlap (p n a b : Nat) : Option (Nat × Nat × Nat) :=
  let l := max p a
  let r := min (p+n) b
  if l < r then some (l-p, l-a, r-l) else none

theorem exact (p n a b dst src count : Nat)
    (h : overlap p n a b = some (dst,src,count)) :
    0 < count ∧ dst + count ≤ n ∧ src + count ≤ b-a ∧
    p + dst = a + src ∧
    ∀ i : Nat, (p + dst ≤ i ∧ i < p + dst + count) ↔
      (p ≤ i ∧ i < p+n ∧ a ≤ i ∧ i < b) := by
  unfold overlap at h
  simp only at h
  split at h
  · simp only [Option.some.injEq, Prod.mk.injEq] at h
    refine ⟨by omega, by omega, by omega, by omega, ?_⟩
    intro i
    omega
  · contradiction

theorem skip_iff_disjoint (p n a b : Nat) :
    overlap p n a b = none ↔ ¬∃ i : Nat, p ≤ i ∧ i < p+n ∧ a ≤ i ∧ i < b := by
  constructor
  · rintro h ⟨i, hi⟩
    unfold overlap at h
    simp only at h
    split at h
    · contradiction
    · omega
  · intro hn
    unfold overlap
    simp only
    split
    · exact False.elim (hn ⟨max p a, by omega⟩)
    · rfl

theorem unchanged_outside {α : Type} (original edited : Nat → α) (p n a b dst src count : Nat)
    (h : overlap p n a b = some (dst,src,count))
    (writes : ∀ i, edited i ≠ original i → p + dst ≤ i ∧ i < p + dst + count)
    (i : Nat) (outside : i < a ∨ b ≤ i) : edited i = original i := by
  apply Classical.byContradiction
  intro change
  have inside := ((exact p n a b dst src count h).2.2.2.2 i).mp (writes i change)
  omega

theorem partition (p n cut a b i : Nat) (h : cut ≤ n) :
    (p ≤ i ∧ i < p+n ∧ a ≤ i ∧ i < b) ↔
    ((p ≤ i ∧ i < p+cut ∧ a ≤ i ∧ i < b) ∨
      (p+cut ≤ i ∧ i < p+cut+(n-cut) ∧ a ≤ i ∧ i < b)) := by
  omega

end Timeline

def main : IO Unit := do
  for p in [:10] do
    for n in [:11] do
      for a in [:11] do
        for b in [a:12] do
          let result := match Timeline.overlap p n a b with
            | none => "-"
            | some (dst,src,count) => s!"{dst},{src},{count}"
          IO.println s!"{p} {n} {a} {b} {result}"
