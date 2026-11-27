export function groupRisks(findings, limitations) {
  const groups = [];
  const byFileAndRule = new Map();
  for (const item of findings) {
    const key = JSON.stringify([item.location.path, item.code]);
    let group = byFileAndRule.get(key);
    if (!group) {
      group = [];
      byFileAndRule.set(key, group);
      groups.push(group);
    }
    group.push(item);
  }
  for (const item of limitations) groups.push([item]);
  return groups;
}
