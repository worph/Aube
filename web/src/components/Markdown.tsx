import { forwardRef } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

function isSameOrigin(src: string): boolean {
  try {
    return new URL(src, window.location.href).origin === window.location.origin
  } catch {
    return false
  }
}

const components: Components = {
  // The text is LLM-written: a remote image would send its URL (and whatever is in it) without a click.
  img({ src, alt, title }) {
    if (typeof src !== 'string' || !src) return <>{alt}</>
    if (isSameOrigin(src)) return <img src={src} alt={alt} title={title} />
    return <a href={src} title={title}>{alt || src}</a>
  },
}

/**
 * Rendered markdown in the shared prose style (index.css `.prose-aube`). Raw HTML is not rendered;
 * images from another origin are shown as links.
 */
export const Markdown = forwardRef<HTMLDivElement, { text: string; className?: string }>(function Markdown({ text, className = '' }, ref) {
  return (
    <div ref={ref} className={`prose-aube ${className}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{text}</ReactMarkdown>
    </div>
  )
})
