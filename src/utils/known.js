/**
 * Who the user knows, by what the user did: gave them a name, or wrote to them.
 * Having received something from someone does not count.
 */
export const memberIds = (members) => (members || []).map((m) => (typeof m === 'string' ? m : m && m.id)).filter(Boolean);

export const knowsPerson = (c) => !!c && !c.blocked && (typeof c.name === 'string' || !!c.alias || !!c.wrote || (c.messages || []).some((m) => m.own));

// A group is known when we made it, wrote in it, or know who invited us.
export function knowsGroup(g, st) {
  return !!g && (!!g.wrote || g.creator === st.myId || knowsPerson((st.contacts || {})[g.creator]) || (g.messages || []).some((m) => m.own));
}

/** The people in a group according to this phone, or null if we are not in it. */
export function groupPeople(st, groupId) {
  const g = (st.groups || {})[groupId];
  return g && !g.kicked ? memberIds(g.members) : null;
}
