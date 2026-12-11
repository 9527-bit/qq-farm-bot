function toId(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function buildSolarTermV2Index(events) {
  const index = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    const id = toId(event?.id);
    if (id <= 0) continue;
    index.set(id, {
      canClaim: event?.canClaim === true,
      claimed: event?.directClaimed === true,
      event,
    });
  }
  return index;
}

function applySolarTermV2State(term, index) {
  const id = toId(term?.id);
  const state = index && id > 0 ? index.get(id) : undefined;
  if (!state) return term;
  return {
    ...term,
    claimable: state.canClaim,
    canClaim: state.canClaim,
    claimed: state.claimed,
    statusLabel: state.claimed ? '已领取' : state.canClaim ? '可领取' : term.statusLabel,
    stateSource: 'protocol-v2',
  };
}

module.exports = {
  buildSolarTermV2Index,
  applySolarTermV2State,
};
