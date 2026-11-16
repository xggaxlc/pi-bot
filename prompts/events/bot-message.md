<event kind="bot_message" from="{{message.fromName}}" bot_id="{{message.fromBotId}}">
{{message.text}}
<note>单向传话：你的回复不会自动回到对方。要回话请用 send_message；要对方交付一份结果请用 assign_task。</note>
</event>
