# Exercise the same form and callbacks without showing a window on the user's desktop.
$ErrorActionPreference = 'Stop'
$script:sentFrames = [Collections.ArrayList]::new()
function Assert-Ui($value,$message) { if (!$value) { throw $message } }
Initialize-ReviewChatWindow { param($frame) [void]$script:sentFrames.Add($frame) }
try {
    Assert-Ui ($form.Text -match '审查对话') 'Chinese title lost'
    $target = [pscustomobject]@{session=('a'*64);run='b237b868-4f5d-4505-835c-34bd82a35ca1';goal='任务甲';phase='running';round=1;updatedAt='2026-11-24T01:00:00Z'}
    Show-ReviewFrame ([pscustomobject]@{type='tasks';tasks=@($target);model='本机模型';demo=$false})
    Assert-Ui ($picker.SelectedIndex -eq -1) 'first task must not be preselected'
    $picker.SelectedIndex = 0
    Assert-Ui ($sentFrames.Count -eq 1 -and $sentFrames[0].type -eq 'select') 'select emitted wrong side effects'
    $v = $sentFrames[0].view
    Show-ReviewFrame ([pscustomobject]@{type='selected';view=$v;phase='running';round=1;applied=[pscustomobject]@{revision=0;text=''}})
    $entry.Text = '换行与标点 🐈'
    Assert-Ui (!$addFiles.Enabled) 'other providers must not offer attachments'
    Send-ReviewMessage 'chat'
    Assert-Ui ($sentFrames.Count -eq 2 -and $sentFrames[1].type -eq 'message' -and $sentFrames[1].text -eq '换行与标点 🐈') 'Chinese content lost'
    Show-ReviewFrame ([pscustomobject]@{type='reply';view=$v;reply='讨论并不应用。';draft='初稿'})
    Assert-Ui ($draft.Text -eq '初稿' -and $sentFrames.Count -eq 2) 'draft was mistakenly applied'
    $draft.Text = "人工编辑：检查换行。"
    Apply-ReviewRule
    Assert-Ui ($sentFrames.Count -eq 3 -and $sentFrames[2].type -eq 'apply' -and $sentFrames[2].text -eq $draft.Text) 'approval did not include edited text'
    Assert-Ui ($sentFrames[2].target.run -eq $target.run) 'approval lost exact run id'
    Show-ReviewFrame ([pscustomobject]@{type='applied';view=$v;phase='reviewing';text=$draft.Text;revision=1})
    Assert-Ui ($status.Text -match '下次|下一次' -and !$apply.Enabled) 'missing in-flight notice or duplicate apply enabled'
    $draft.Text = '手动改了，还没有生效。'
    Assert-Ui (($draftTitle.Text -match '未应用') -and $apply.Enabled -and $sentFrames.Count -eq 3) 'new edit must not be labeled as the active rule'
    Show-ReviewFrame ([pscustomobject]@{type='tasks';tasks=@();model='本机模型';demo=$false})
    Assert-Ui (!$apply.Enabled -and !$submit.Enabled) 'stale selection still actionable'
    Assert-Ui ($draft.Text -eq '手动改了，还没有生效。') 'refresh discarded the draft when its task disappeared'
    $closed = $sentFrames[$sentFrames.Count-1]
    Show-ReviewFrame ([pscustomobject]@{type='selected';view=$closed.view})
    Assert-Ui (!$apply.Enabled -and !$entry.Enabled -and $draft.ReadOnly) 'deselection acknowledgement reactivated the stale task'
    Set-DeskSelection $null

    $oldChat = [pscustomobject]@{chatId='01a00000-0000-7000-8000-000000000001';goal='之前的聊天';phase='chat';archived=$true;updatedAt='2026-11-24T01:00:00Z'}
    $newChat = [pscustomobject]@{chatId='01a00000-0000-7000-8000-000000000002';goal='新窗口的聊天';phase='chat';updatedAt='2026-11-24T02:00:00Z'}
    Show-ReviewFrame ([pscustomobject]@{type='tasks';tasks=@($oldChat,$target);model='Gemini · Antigravity';demo=$false;sharesSelectedChat=$true})
    Assert-Ui ($picker.Items.Count -eq 2 -and $picker.Items[0] -match '已归档聊天') 'archived chat or active task missing from picker'
    Assert-Ui ($privacy.Text -match '所选.*Codex' -and $privacy.Text -match '发给') 'missing selected-context disclosure'
    $picker.SelectedIndex = 0
    $selection = $sentFrames[$sentFrames.Count-1]
    Assert-Ui ($selection.type -eq 'select' -and $selection.target.Count -eq 1 -and $selection.target.chatId -eq $oldChat.chatId) 'pure chat selection requires a chat-only key'
    $v = $selection.view
    Show-ReviewFrame ([pscustomobject]@{type='selected';view=$v;phase='chat';round=0;canApply=$false;applied=[pscustomobject]@{revision=0;text=''}})
    $entry.Text = '帮我提炼这项验收要求'
    $draft.Text = '尚未发送的草案'
    $picture = Join-Path ([IO.Path]::GetTempPath()) '示意图.png'
    Set-DeskFiles @($picture)
    Assert-Ui ($addFiles.Enabled -and $clearFiles.Enabled -and $attachmentNames.Text -match '示意图.png') 'selected attachment not visible'
    Assert-Ui ($submit.Enabled -and $suggest.Enabled -and !$draft.ReadOnly -and !$apply.Enabled -and $status.Text -match '无法应用') 'pure chat should support talking and drafting only'
    $beforeRefresh = $sentFrames.Count
    Show-ReviewFrame ([pscustomobject]@{type='tasks';tasks=@($newChat,$oldChat,$target);model='Gemini · Antigravity';demo=$false;sharesSelectedChat=$true})
    Assert-Ui ($picker.Items.Count -eq 3 -and $picker.SelectedIndex -eq 1 -and $sentFrames.Count -eq $beforeRefresh) 'refresh did not retain the selected chat or show the new one'
    Assert-Ui ($draft.Text -eq '尚未发送的草案' -and $entry.Text -eq '帮我提炼这项验收要求') 'refresh interrupted typing'
    Send-ReviewMessage 'draft'
    $message = $sentFrames[$sentFrames.Count-1]
    Assert-Ui ($message.type -eq 'message' -and $message.mode -eq 'draft' -and $message.target.Count -eq 1 -and $message.target.chatId -eq $oldChat.chatId) 'draft sent with wrong pure chat key'
    Assert-Ui ($message.selectedFiles.Count -eq 1 -and $message.selectedFiles[0] -eq $picture) 'native file choice not sent for the selected chat'
    Show-ReviewFrame ([pscustomobject]@{type='reply';view=$v;reply='这是一个建议。';draft='聊天草案';codexContextStatus='truncated';
        workspaceFileStatus=[pscustomobject]@{textCount=1;imageCount=0;truncated=@('part.md');omitted=@([pscustomobject]@{name='示意图.png';reason='读取失败'})}})
    Assert-Ui ($draft.Text -eq '聊天草案' -and !$apply.Enabled -and $status.Text -match '无法应用') 'pure-chat draft reply must keep Apply disabled'
    Assert-Ui ($status.Text -match '部分前文') 'truncated context result was not visible'
    Assert-Ui ($log.Text -match 'part.md' -and $log.Text -match '示意图.png.*读取失败') 'file results not visible'
    Assert-Ui (!$clearFiles.Enabled) 'attachments unexpectedly persisted beyond the completed send'
    Apply-ReviewRule
    Assert-Ui ($sentFrames[$sentFrames.Count-1].type -eq 'message') 'pure chat emitted an apply frame'
    Show-ReviewFrame ([pscustomobject]@{type='tasks';tasks=@($oldChat,$target);model='本机模型';demo=$false;notice='暂时无法读取新聊天'})
    Assert-Ui ($status.Text -match '暂时无法读取新聊天') 'backend list notice was hidden'
    $chatWithRun = [pscustomobject]@{chatId=$oldChat.chatId;session=$target.session;run=$target.run;goal=$target.goal;phase='running';updatedAt=$target.updatedAt}
    $beforeRefresh = $sentFrames.Count
    Show-ReviewFrame ([pscustomobject]@{type='tasks';tasks=@($chatWithRun,$newChat);model='本机模型';demo=$false})
    Assert-Ui ($entry.Enabled -and $draft.Text -eq '聊天草案' -and !$apply.Enabled -and $sentFrames.Count -eq $beforeRefresh) 'starting a run interrupted the already selected plain chat'
    Assert-Ui ($picker.Items.Count -eq 3 -and $picker.Items[$picker.SelectedIndex] -match '之前的聊天') 'refresh should keep the plain selection and make its new run selectable'
    Assert-Ui ($status.Text -notmatch '暂时无法读取新聊天') 'a successful refresh retained the expired list notice'
    $entry.Text='还没发送的留言'
    Show-ReviewFrame ([pscustomobject]@{type='error';view=$v;operation='message';code='STALE_CHAT';text='这个聊天已不可用'})
    Assert-Ui ($entry.ReadOnly -and !$submit.Enabled -and $draft.ReadOnly -and !$apply.Enabled) 'stale chat input stayed actionable'
    Assert-Ui ($entry.Enabled -and $entry.Text -eq '还没发送的留言') 'stale chat made an unsent message unavailable to copy'
    [Console]::WriteLine('FORM-OK')
} finally { $form.Dispose() }
