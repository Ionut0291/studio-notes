// Notifications on this device: asking for permission and telling the server where to send them.
import { get, post } from './api.js';

const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const ready = () => Promise.race([navigator.serviceWorker.ready, new Promise((_, no) => { setTimeout(() => no(new Error('The app is still being set up. Close it, open it again and retry.')), 10000); })]);
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const same = (a, b) => !!a && a.byteLength === b.length && new Uint8Array(a).every((x, i) => x === b[i]);
const deviceName = () => {
  const u = navigator.userAgent;
  const os = /iPhone/.test(u) ? 'iPhone' : isApple ? 'iPad' : /Android/.test(u) ? 'Android' : /Mac/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows' : 'Computer';
  const br = /Edg\//.test(u) ? 'Edge' : /Firefox\//.test(u) ? 'Firefox' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : '';
  return br && !isApple ? `${os}, ${br}` : os;
};

// 'on', 'off', 'blocked', or the reason it can't work here: 'insecure', 'install' (iPhone and iPad), 'unsupported'
export async function state() {
  if (!window.isSecureContext) return 'insecure';
  if (isApple && !standalone()) return 'install';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  if (Notification.permission !== 'granted') return 'off';
  const reg = await navigator.serviceWorker.getRegistration();
  return await reg?.pushManager.getSubscription() ? 'on' : 'off';
}
async function register() {
  const { key } = await get('/push'); const want = bytes(key);
  const pm = (await ready()).pushManager;
  let sub = await pm.getSubscription();
  // Made for another server (for example after starting again from an empty one): make a new one.
  if (sub && sub.options?.applicationServerKey && !same(sub.options.applicationServerKey, want)) { await sub.unsubscribe(); sub = null; }
  sub ||= await pm.subscribe({ userVisibleOnly: true, applicationServerKey: want });
  await post('/push/subscribe', { ...sub.toJSON(), device: deviceName() });
  return sub;
}
export async function enable() {
  const answer = await Notification.requestPermission(); // must come first: browsers only ask right after a tap
  if (answer !== 'granted') throw new Error(answer === 'denied' ? 'Notifications are blocked for this app in the device settings' : 'Notifications were not allowed');
  await register();
}
// When the app starts: make sure the server still knows this device (it may have moved to another server).
export const keep = async () => { if (await state() === 'on') await register(); };
export async function disable() {
  const sub = await (await navigator.serviceWorker?.getRegistration())?.pushManager?.getSubscription();
  if (!sub) return;
  await post('/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe();
}
export async function test() { const sub = await (await ready()).pushManager.getSubscription(); await post('/push/test', { endpoint: sub?.endpoint || 'none' }); }
