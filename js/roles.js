// Crew roles, their colours, and the quick calls. Shared by the phone and the hub.

export const ROLES = [
  { id: 'sound', name: 'Sound', color: '#7FB3D5' },
  { id: 'lighting', name: 'Lighting', color: '#C29A45' },
  { id: 'av', name: 'AV', color: '#E58FB0' },
  { id: 'backstage', name: 'Backstage', color: '#7BC47F' },
  { id: 'sm', name: 'Stage Manager', short: 'SM', color: '#E0743A' },
];

export const EVERYONE = 'all';

export function role(id) {
  return ROLES.find((r) => r.id === id) || null;
}

export function roleName(id) {
  if (id === EVERYONE) return 'Everyone';
  const r = role(id);
  return r ? r.name : 'Crew';
}

export function roleColor(id) {
  const r = role(id);
  return r ? r.color : '#F2B78E';
}

// Quick calls: a tap sends one to everyone (or the selected role). Every
// receiving screen flashes in the call's colour and plays its tone.
export const CALLS = [
  { id: 'standby', label: 'Standby', color: '#C29A45', ink: '#2A0810', tone: [660, 660] },
  { id: 'go', label: 'Go', color: '#7BC47F', ink: '#2A0810', tone: [880] },
  { id: 'miccheck', label: 'Mic check', color: '#7FB3D5', ink: '#2A0810', tone: [520, 780] },
  { id: 'help', label: 'Need help', color: '#C62828', ink: '#FFFFFF', tone: [990, 740, 990, 740] },
];

export function call(id) {
  return CALLS.find((c) => c.id === id) || null;
}

// Talking to one role goes back to Everyone after this long without talking.
export const TARGET_TIMEOUT_MS = 10000;
