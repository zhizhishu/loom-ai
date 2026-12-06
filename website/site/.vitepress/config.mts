import { defineConfig } from 'vitepress'

// The public origin is deployment configuration, not a product constant.
// Set LOOM_SITE_ORIGIN (for example https://example.com) when publishing;
// when it is unset the build stays origin-agnostic and emits no sitemap.
const origin = (process.env.LOOM_SITE_ORIGIN || '').replace(/\/+$/, '')

export default defineConfig({
  title: 'LOOM',
  base: '/',
  cleanUrls: false,
  lang: 'en-US',
  locales: {
    root: { label: 'English', lang: 'en-US' },
    zh: { label: '简体中文', lang: 'zh-CN' }
  },
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/assets/mark.svg' }],
    ['link', { rel: 'stylesheet', href: '/assets/site.css' }],
    ['meta', { name: 'theme-color', content: '#fbfbfa' }]
  ],
  ...(origin ? { sitemap: { hostname: origin } } : {}),
  transformHtml(html, id) {
    const path = id.replaceAll('\\', '/')
    const page = path.includes('/docs/') ? 'docs' : path.includes('/download/') ? 'download' : 'home'
    const lang = path.includes('/zh/') ? 'zh' : 'en'
    return html.replace('<body', `<body data-page="${page}" data-lang="${lang}"`)
  }
})
