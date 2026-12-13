// Starter templates for new notes. `category` is matched by name against the workspace's categories.
const uid = () => Math.random().toString(36).slice(2, 10);
const b = (type, text = '', extra = {}) => ({ id: uid(), type, text, ...extra });
const todo = (text) => b('todo', text, { checked: false });

export const TEMPLATES = [
  { id: 'blank', name: 'Blank note', emoji: '📄', desc: 'Start from an empty page', blocks: () => [b('p')] },
  {
    id: 'idea', name: 'Video idea', emoji: '💡', desc: 'Pitch, hook, titles and thumbnail concept', category: 'Video idea', status: 'idea', icon: '💡',
    blocks: () => [
      b('callout', '<b>One-line pitch:</b> ', { emoji: '🎯', color: 'red' }),
      b('h2', 'The hook'), b('p', 'What happens in the first 10 seconds that makes people stay?'),
      b('h2', 'Why now & who is it for'), b('ul', 'Audience: '), b('ul', 'Why it will perform: '),
      b('h2', 'Title ideas'), b('ol', ''), b('ol', ''), b('ol', ''),
      b('h2', 'Thumbnail concept'), b('p', 'Main subject, emotion, text (3 words max), colours…'),
      b('h2', 'References & research'), b('p', 'Paste links on their own line to get preview cards.'),
    ],
  },
  {
    id: 'script', name: 'Full video script', emoji: '📝', desc: 'Hook → intro → main points → CTA → outro', category: 'Script', status: 'scripting', type: 'long', icon: '📝',
    blocks: () => [
      b('callout', 'Tip: open the <b>Teleprompter</b> from the top bar when you are ready to record. Headings are shown as section markers.', { emoji: '🎙️', color: 'blue' }),
      b('h2', 'Hook (0:00 – 0:30)'), b('p', ''),
      b('h2', 'Intro'), b('p', ''),
      b('h2', 'Main content'), b('h3', 'Point 1'), b('p', ''), b('h3', 'Point 2'), b('p', ''), b('h3', 'Point 3'), b('p', ''),
      b('h2', 'Sponsor segment'), b('p', ''),
      b('h2', 'Call to action'), b('p', 'Subscribe / comment prompt / next video…'),
      b('h2', 'Outro & end screen'), b('p', ''),
      b('divider'),
      b('h3', 'B-roll & on-screen notes'), b('ul', ''),
    ],
  },
  {
    id: 'short', name: 'YouTube Short', emoji: '⚡', desc: 'Fast hook, beats, on-screen text, loop', category: 'Shorts', status: 'idea', type: 'short', icon: '⚡',
    blocks: () => [
      b('h2', 'Hook (first 2 seconds)'), b('p', ''),
      b('h2', 'Beats'), b('ol', ''), b('ol', ''), b('ol', ''),
      b('h2', 'On-screen text'), b('ul', ''),
      b('h2', 'Loop / ending'), b('p', 'How does the last frame lead back into the first?'),
      b('h2', 'Audio'), b('p', 'Trending sound or voiceover?'),
    ],
  },
  {
    id: 'sponsor', name: 'Sponsorship deal', emoji: '💰', desc: 'Brand, rate, deliverables and deadlines', category: 'Sponsorship', priority: 3, icon: '💰',
    blocks: () => [
      b('h2', 'Deal'), b('ul', '<b>Brand:</b> '), b('ul', '<b>Contact:</b> '), b('ul', '<b>Rate:</b> '), b('ul', '<b>Payment terms:</b> '), b('ul', '<b>Usage rights / exclusivity:</b> '),
      b('h2', 'Deliverables'), todo('Contract signed'), todo('Brief & talking points received'), todo('Script sent for approval'), todo('Draft video sent for approval'), todo('Video live'), todo('Invoice sent'), todo('Payment received'),
      b('h2', 'Talking points'), b('ul', ''),
      b('h2', 'Key dates'), b('ul', 'Draft due: '), b('ul', 'Go-live: '),
      b('callout', 'Remember to tick “includes paid promotion” in YouTube Studio and disclose verbally in the video.', { emoji: '⚠️', color: 'amber' }),
    ],
  },
  {
    id: 'upload', name: 'Upload checklist', emoji: '✅', desc: 'Everything to tick before hitting publish', status: 'editing', icon: '✅',
    blocks: () => [
      b('h2', 'Before upload'), todo('Watched the final export start to finish'), todo('Audio levels and music licences checked'), todo('Captions / subtitles ready'),
      b('h2', 'Packaging'), todo('Title (under ~70 characters)'), todo('Thumbnail + A/B test variants'), todo('Description with timestamps and links'), todo('Tags and hashtags'), todo('Category, language and audience settings'),
      b('h2', 'On the video'), todo('End screen'), todo('Cards'), todo('Added to playlist'), todo('Paid promotion box (if sponsored)'),
      b('h2', 'Launch'), todo('Scheduled / premiere set'), todo('Pinned comment'), todo('Community post'), todo('Shared to socials'), todo('Reply to first comments'),
    ],
  },
  {
    id: 'collab', name: 'Collab outreach', emoji: '🤝', desc: 'Who, why, the pitch and follow-ups', category: 'Video idea', icon: '🤝',
    blocks: () => [
      b('ul', '<b>Creator:</b> '), b('ul', '<b>Channel link:</b> '), b('ul', '<b>Why them:</b> '),
      b('h2', 'Video concept together'), b('p', ''),
      b('h2', 'Pitch message'), b('quote', 'Hey! Big fan of …'),
      b('h2', 'Follow-ups'), todo('First message sent'), todo('Follow-up after 1 week'), todo('Call booked'),
    ],
  },
  {
    id: 'review', name: 'Video performance review', emoji: '📈', desc: 'Learn from analytics after 48 hours / 7 days', category: 'Research', icon: '📈',
    blocks: () => [
      b('h2', 'Numbers'), b('ul', 'Views (48h): '), b('ul', 'Impressions CTR: '), b('ul', 'Average view duration / %: '), b('ul', 'Subscribers gained: '),
      b('h2', 'Retention graph notes'), b('p', 'Where did people drop? Any spikes?'),
      b('h2', 'What worked'), b('ul', ''),
      b('h2', 'What to change next time'), b('ul', ''),
    ],
  },
];
