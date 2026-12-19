INSERT INTO tips (category_slug, badge, title, description, steps_html)
VALUES (
  'repair',
  'Network',
  'Reset Windows Network',
  'Flush DNS and reset Winsock to fix internet issues.',
  '["Open CMD as Admin.","Run <code>ipconfig /flushdns</code>","Run <code>netsh winsock reset</code> and restart PC."]'
);