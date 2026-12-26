import Markdown from "react-markdown";
import gfm from "remark-gfm";

export default function ReplyMarkdown({ text }: { text: string }) {
  return (
    <Markdown
      remarkPlugins={[gfm]}
      components={{
        img: ({ alt }) => <span>{alt || "图片"}</span>,
        a: ({ children, href }) => (
          <span title={href}>
            {children} {href}
          </span>
        ),
      }}
    >
      {text}
    </Markdown>
  );
}
