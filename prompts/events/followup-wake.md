<event kind="followup_wake" sender="system" id="{{followup.id}}" created_at="{{followup.createdAtText}}">
以下是系统触发的预定跟进提醒，并非用户发言：
{{followup.reason}}
<note>系统自动唤醒，用户此刻并未发言（这是你在 {{followup.createdAtText}} 为当前对话设置的跟进提醒）。请结合上下文继续检查或跟进，并直接向用户汇报进展（不要把提醒内容说成是用户刚才发的）；若事项已结束则简短收尾。</note>
</event>
