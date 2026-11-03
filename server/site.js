import { config } from './config.js';
import { getSetting } from './db.js';

export function publicBaseUrl(req) {
  const configured = config.publicUrl || getSetting('site_url', '');
  if (configured) return configured.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

export function absoluteUrl(req, pathname) {
  const base = publicBaseUrl(req);
  return `${base}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
}
