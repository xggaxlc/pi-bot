<event kind="external_message" source="{{message.source}}">
{{message.text}}
<note>这是外部经 MCP 传来的单向消息：不是用户本人，也不是其他 Bot。用 send_message 无法回话，也不要尝试回话；直接在当前主对话中处理并向用户说明。</note>
</event>
