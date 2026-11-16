<event kind="bot_message" from="{{message.fromName}}" bot_id="{{message.fromBotId}}">
{{message.text}}
<note>单向传话：你在当前主对话的回复直接面向真实用户，不会自动发给对方。对方转交或同步给你的事，直接在当前主对话处理并向用户说明，不要向对方汇报细节或让对方验收；完成后如需知会，最多调一次 send_message 简短告知即止。若此消息已是结果告知、通知或客套，严禁再调 send_message 回话或给建议，防止来回互发。</note>
</event>
