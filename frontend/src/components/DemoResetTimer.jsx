import { useEffect, useState } from 'react';
import { api } from '../lib/api';

const isDemo = () => {
  try { return localStorage.getItem('is_demo_session') === '1'; }
  catch { return false; }
};

export default function DemoResetTimer() {
  const [active, setActive] = useState(isDemo());

  useEffect(() => {
    const t = setInterval(() => setActive(isDemo()), 3000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    let end = 0;
    let stop = false;
    const sync = async () => {
      try {
        const { data } = await api.get('/public/demo-reset-info');
        if (!stop) end = Date.now() + data.seconds_left * 1000;
      } catch { /* negeren */ }
    };
    sync();
    const tick = setInterval(() => {
      if (!end) return;
      const s = Math.max(0, Math.round((end - Date.now()) / 1000));
      if (s === 0) {
        end = 0;
        setTimeout(() => window.location.reload(), 4000);
      }
    }, 1000);
    const resync = setInterval(sync, 5 * 60 * 1000);
    return () => { stop = true; clearInterval(tick); clearInterval(resync); };
  }, [active]);

  return null;
}
