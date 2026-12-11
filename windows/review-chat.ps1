$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function New-DeskGrid($columns, $rows) {
    $g = [Windows.Forms.TableLayoutPanel]::new()
    $g.ColumnCount = $columns; $g.RowCount = $rows
    $g.Dock = 'Fill'; $g.Margin = [Windows.Forms.Padding]::new(0)
    return $g
}
function Add-DeskColumn($grid, $type, $width) {
    [void]$grid.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new([Windows.Forms.SizeType]$type,[single]$width))
}
function Add-DeskRow($grid, $type, $height) {
    [void]$grid.RowStyles.Add([Windows.Forms.RowStyle]::new([Windows.Forms.SizeType]$type,[single]$height))
}
function New-DeskControl($type, $name, $caption) {
    $c = New-Object ('Windows.Forms.' + $type)
    $c.Name = $name; $c.AccessibleName = $caption; $c.Text = $caption; $c.Dock = 'Fill'
    if ($type -eq 'Label') { $c.TextAlign = 'MiddleLeft'; $c.AutoEllipsis = $true }
    return $c
}
function Add-DeskItem($grid,$c,$col,$row) { $grid.Controls.Add($c,$col,$row) }
function Set-DeskStatus($message, $warn=$false) {
    $status.Text = $message
    $status.ForeColor = if ($warn) { [Drawing.Color]::Maroon } else { [Drawing.Color]::FromArgb(34,65,80) }
}
function Write-DeskLog($who,$message) {
    $nl=[Environment]::NewLine
    $log.AppendText($who+'：'+($message -replace '\r?\n',$nl)+$nl+$nl)
    $log.SelectionStart=$log.TextLength; $log.ScrollToCaret()
}
function Emit-DeskFrame($item) { & $script:emitFrame $item }
function Get-DeskKey($task) {
    if ($task.run) { return @{session=$task.session;run=$task.run} }
    return @{chatId=$task.chatId}
}
function Is-DeskTask($a,$b) {
    if ($null -eq $a -or $null -eq $b) { return $false }
    if ($a.run -or $b.run) { return ($a.session -ceq $b.session -and $a.run -ceq $b.run) }
    return ($a.chatId -and $a.chatId -ceq $b.chatId)
}
function Get-DeskPhase($p) {
    switch ($p) { 'planning' {'派工中'} 'running' {'执行中'} 'reviewing' {'审查中'} 'continuing' {'待复审'} 'chat' {'Codex 聊天'} default {$p} }
}
function Set-DeskFiles($paths) {
    $script:selectedFiles=@($paths | Where-Object { $_ } | Select-Object -Unique)
    $names=@($script:selectedFiles | ForEach-Object { [IO.Path]::GetFileName($_) })
    $attachmentNames.Text=if ($names.Count) { $names -join '、' } else { '可添加截图或文本文件，也可在消息中写工作区相对路径。' }
    Update-DeskButtons
}
function Choose-DeskFiles {
    if (!$addFiles.Enabled) { return }
    $dialog=[Windows.Forms.OpenFileDialog]::new()
    try {
        $dialog.Title='为这条消息选择参考文件'; $dialog.Multiselect=$true; $dialog.CheckFileExists=$true; $dialog.RestoreDirectory=$true
        $dialog.Filter='截图、文档和常见文本|*.png;*.jpg;*.jpeg;*.webp;*.pdf;*.docx;*.txt;*.md;*.html;*.css;*.js;*.ts;*.py;*.ps1;*.yaml;*.yml;*.json;*.csv|所有文件|*.*'
        if ($dialog.ShowDialog($form) -eq 'OK') { Set-DeskFiles ($script:selectedFiles+$dialog.FileNames) }
    } finally { $dialog.Dispose() }
}
function Write-DeskFileResult($files) {
    if (!$files) { return }
    $parts=@()
    if ($files.textCount -or $files.imageCount) { $parts+=('已附 '+$files.textCount+' 个文本文件和 '+$files.imageCount+' 张图片。') }
    if (@($files.truncated).Count -gt 0 -and $files.truncated) { $parts+=('仅附部分正文：'+($files.truncated -join '、')) }
    foreach ($item in $files.omitted) { if ($item) { $parts+=('已跳过 '+$item.name+'（'+$item.reason+'）') } }
    if ($parts.Count) { Write-DeskLog '参考文件' ($parts -join [Environment]::NewLine) }
}
function Update-DeskButtons {
    $valid=($null -ne $script:chosen -and $script:selectedReady)
    if ($valid -and $script:canApply -and $script:rev -gt 0) {
        $draftTitle.Text=if ($draft.Text.Trim() -ceq $script:appliedText) {
            '本任务规则 · 已应用第 '+$script:rev+' 版（可修改后替换）'
        } else { '规则草案 · 修改未应用（当前生效：第 '+$script:rev+' 版）' }
    }
    $entry.Enabled=($valid -or ![string]::IsNullOrWhiteSpace($entry.Text))
    $entry.ReadOnly=(!$valid)
    $draft.ReadOnly=(!$valid)
    $submit.Enabled=($valid -and !$script:waiting -and ![string]::IsNullOrWhiteSpace($entry.Text))
    $suggest.Enabled=($valid -and !$script:waiting -and ($script:haveHistory -or ![string]::IsNullOrWhiteSpace($entry.Text)))
    $apply.Enabled=($valid -and $script:canApply -and !$script:applying -and ![string]::IsNullOrWhiteSpace($draft.Text) -and $draft.Text.Trim() -cne $script:appliedText)
    $simulate.Enabled=($valid -and $script:chosen.run -and !$script:simulating)
    $addFiles.Enabled=($valid -and $script:sharesSelectedChat -and !$script:waiting)
    $clearFiles.Enabled=($addFiles.Enabled -and $script:selectedFiles.Count -gt 0)
}
function Set-DeskSelection($task,$preserveDraft=$false) {
    $script:viewId++; $script:chosen=$task; $script:selectedReady=$false; $script:canApply=$false
    $script:selectionPending=($null -ne $task)
    $script:preserveDraft=$preserveDraft
    $script:haveHistory=$false; $script:waiting=$false; $script:applying=$false; $script:simulating=$false
    Set-DeskFiles @()
    $script:appliedText=''; $script:rev=0; $script:draftAtSend=''; $script:sentText=''
    if (!$preserveDraft) { $log.Clear();$entry.Clear();$draft.Clear() }
    $draftTitle.Text='规则草案   ·   尚未应用'
    if ($null -ne $task) {
        if ($task.run) {
            $scope.Text='本任务：'+$task.goal+'  /  '+$task.run.Substring(0,8)
            Set-DeskStatus '正在读取本任务已应用的规则…'
        } else {
            $scope.Text='Codex 聊天：'+$task.goal
            Set-DeskStatus '正在选择聊天…'
        }
        Emit-DeskFrame @{type='select';view=$script:viewId;target=(Get-DeskKey $task)}
    } else {
        $scope.Text='在上方选择一个 Codex 聊天或审查任务。'
        Emit-DeskFrame @{type='select';view=$script:viewId;target=$null}
    }
    Update-DeskButtons
}
function Send-ReviewMessage($kind) {
    if (!$script:selectedReady -or $script:waiting) { return }
    $value=$entry.Text.Trim()
    if (!$value -and $kind -eq 'draft' -and $script:haveHistory) { $value='请把我们在这个窗口讨论的验收重点整理成可编辑的规则。' }
    if (!$value) { return }
    $script:sentText=$entry.Text; $script:draftAtSend=$draft.Text; $script:waiting=$true
    Write-DeskLog '你' $value
    if ($script:sharesSelectedChat) { Set-DeskStatus '正在准备所选聊天的前文，并等待 Gemini 回复。' }
    else { Set-DeskStatus '正在等审查模型回复。' }
    $frame=@{type='message';view=$script:viewId;target=(Get-DeskKey $script:chosen);text=$value;mode=$kind}
    if ($script:sharesSelectedChat -and $script:selectedFiles.Count) { $frame.selectedFiles=@($script:selectedFiles) }
    Emit-DeskFrame $frame
    Update-DeskButtons
}
function Apply-ReviewRule {
    if (!$apply.Enabled -or !$script:selectedReady) { return }
    $script:applying=$true
    Emit-DeskFrame @{type='apply';view=$script:viewId;target=(Get-DeskKey $script:chosen);text=$draft.Text}
    Set-DeskStatus '正在保存到所选任务…';Update-DeskButtons
}

function Show-ReviewFrame($f) {
    if ($f.type -eq 'tasks') {
        $script:isDemo=[bool]$f.demo; $simulate.Visible=$script:isDemo
        $script:sharesSelectedChat=[bool]$f.sharesSelectedChat
        $attachmentBar.Visible=$script:sharesSelectedChat
        $root.RowStyles[5].Height=if ($script:sharesSelectedChat) { 35 } else { 0 }
        if (!$script:sharesSelectedChat) { Set-DeskFiles @() }
        $privacy.Text=if ($script:sharesSelectedChat) {
            '点击发送或整理为草案，会把所选 Codex 聊天的近期文字、相关文本文件和已附截图发给官方 Antigravity 的 Gemini。请勿发送敏感内容。'
        } else { '审查模型只收到本窗口主动发送的文字和最近几轮讨论。请勿粘贴密钥。' }
        $model.Text=if ($script:isDemo) { '离线体验 · 本机模拟审查模型，不用密钥或额度' } else { '审查接口：'+$f.model }
        $items=@($f.tasks | Where-Object { $null -ne $_ })
        $old=$script:chosen
        if ($old.chatId -and !$old.run) {
            $linked=@($items | Where-Object { $_.chatId -ceq $old.chatId })
            # Show the new run as a distinct choice while the selected conversation stays in place.
            if ($linked.Count -eq 1 -and $linked[0].run) { $items=@($old)+$items }
        }
        $keep=-1; $script:filling=$true
        try {
            $picker.Items.Clear();$script:taskItems=$items
            for ($i=0;$i -lt $items.Count;$i++) {
                $it=$items[$i];$stamp=[DateTimeOffset]::Parse([string]$it.updatedAt).LocalDateTime.ToString('MM-dd HH:mm:ss')
                $title=if ($it.title) { $it.title } else { $it.goal }
                $phase=if ($it.archived) { '已归档聊天' } else { Get-DeskPhase $it.phase }
                $caption=$title+'  ·  '+$phase+'  ·  '+$stamp
                if ($it.run) { $caption+='  ·  '+$it.run.Substring(0,8) }
                [void]$picker.Items.Add($caption)
                if (Is-DeskTask $it $old) { $keep=$i }
            }
            $picker.SelectedIndex=$keep
        } finally { $script:filling=$false }
        if ($old -and $keep -lt 0) {
            $script:viewId++; $script:selectedReady=$false; $script:selectionPending=$false; $script:canApply=$false
            Set-DeskFiles @()
            Emit-DeskFrame @{type='select';view=$script:viewId;target=$null}
            Set-DeskStatus '原选择已不可用。已保留本窗口中的文字，可先复制再选择其他聊天。' $true
        } elseif ($keep -ge 0 -and !$script:selectedReady -and !$script:selectionPending) { Set-DeskSelection $items[$keep] $true }
        elseif ($keep -lt 0) {
            if ($items.Count -eq 0) { Set-DeskStatus '没有读到 Codex 聊天或审查任务。打开聊天后请点刷新列表。' $true }
            else { Set-DeskStatus ('找到 '+$items.Count+' 个可选聊天或任务。请先选择一个。') }
        }
        $previousNotice=$script:listNotice; $script:listNotice=[string]$f.notice
        if ($script:listNotice) { Set-DeskStatus $script:listNotice $true }
        elseif ($previousNotice -and $status.Text -ceq $previousNotice) { Set-DeskStatus '列表已刷新。' }
        Update-DeskButtons;return
    }
    if ($null -ne $f.view -and [int]$f.view -ne $script:viewId) { return }
    switch ($f.type) {
        'selected' {
            if (!$script:selectionPending) { return }
            $script:selectionPending=$false
            $script:selectedReady=$true; $script:rev=[int]$f.applied.revision; $script:appliedText=[string]$f.applied.text
            $script:canApply=($script:chosen.run -and ($null -eq $f.canApply -or $f.canApply))
            if (!$script:preserveDraft -or !$draft.Text.Trim()) { $draft.Text=$script:appliedText }
            if ($script:canApply) {
                $draftTitle.Text='规则草案 · 仅按右下角按钮才生效'
                Set-DeskStatus ('第 '+$f.round+' 轮 · '+(Get-DeskPhase $f.phase)+'。可以先聊，也可以直接写规则。')
            } else {
                $draftTitle.Text='规则草案 · 当前聊天无法应用'
                Set-DeskStatus '可以讨论和整理草案。当前聊天没有进行中的审查任务，无法应用规则。'
            }
        }
        'reply' {
            $script:waiting=$false; $script:haveHistory=$true
            if ($entry.Text -ceq $script:sentText) { $entry.Clear() }
            Set-DeskFiles @()
            Write-DeskFileResult $f.workspaceFileStatus
            Write-DeskLog '审查模型' $f.reply
            if ($f.draft) {
                if ($draft.Text -ceq $script:draftAtSend) {
                    $draft.Text=$f.draft
                    if ($script:canApply) { Set-DeskStatus '模型给了草案。请先检查或编辑，再决定是否应用。' }
                    else { Set-DeskStatus '草案可编辑或复制。当前聊天无法应用规则。' }
                }
                else { Write-DeskLog '新草案（保留了你下方的编辑）' $f.draft; Set-DeskStatus '新草案在对话里，没有覆盖你正在编辑的文字。' }
            } else { Set-DeskStatus '已回复，审查规则没有变化。' }
            $contextStatus=switch ($f.codexContextStatus) {
                'included' { '已附所选聊天的近期文字。' }
                'truncated' { '本次附上了所选聊天的部分前文。' }
                'empty' { '所选聊天没有可用前文。' }
                'unlinked' { '这个任务没有关联到可读取的 Codex 聊天。' }
            }
            if ($contextStatus) { Set-DeskStatus ($status.Text+' '+$contextStatus) }
        }
        'applied' {
            $script:applying=$false;$script:rev=[int]$f.revision;$script:appliedText=[string]$f.text
            $draftTitle.Text='本任务规则 · 已应用第 '+$script:rev+' 版（可修改后替换）'
            if ($f.phase -eq 'reviewing') { Set-DeskStatus '已应用到本任务。正在进行的审查不变，从下一次审查开始使用。' }
            else { Set-DeskStatus '已应用到本任务，从下一次审查开始使用。没有向 Codex 发消息。' }
        }
        'demoResult' {
            $script:simulating=$false;Write-DeskLog '模拟审查实际收到' $f.text
            Set-DeskStatus '结果已显示在对话区，这条模拟记录不会加入旁聊请求。'
        }
        'error' {
            if ($f.operation -eq 'select') { $script:selectionPending=$false }
            if ($f.operation -eq 'message') { $script:waiting=$false }
            if ($f.operation -eq 'apply') { $script:applying=$false }
            if ($f.operation -eq 'demoStop') { $script:simulating=$false }
            if ($f.code -in @('STALE_TASK','STALE_CHAT','RULE_CONFLICT')) {
                $script:selectedReady=$false; $script:selectionPending=$false; $script:canApply=$false
            }
            Set-DeskStatus ([string]$f.text) $true
        }
    }
    Update-DeskButtons
}

function Initialize-ReviewChatWindow([scriptblock]$emit) {
    $script:emitFrame=$emit
    [Windows.Forms.Application]::EnableVisualStyles()
    $script:form=[Windows.Forms.Form]::new()
    $heading=if ($env:YOPO_ACP_DESKTOP_WINDOW -eq '1') { 'Gemini 方案讨论与审查' } else { '审查对话' }
    $form.Text='Yo-po · '+$heading; $form.StartPosition='CenterScreen'; $form.AutoScaleMode='Dpi'
    $form.ClientSize=[Drawing.Size]::new(824,706);$form.MinimumSize=[Drawing.Size]::new(690,645)
    $form.Font=[Drawing.Font]::new('Microsoft YaHei UI',10)
    $script:root=New-DeskGrid 1 10; $root.Padding=[Windows.Forms.Padding]::new(15,10,15,10);$form.Controls.Add($root)
    Add-DeskColumn $root 'Percent' 100
    foreach ($h in @(36,41,43,32)) { Add-DeskRow $root 'Absolute' $h }
    Add-DeskRow $root 'Percent' 61; Add-DeskRow $root 'Absolute' 0; Add-DeskRow $root 'Absolute' 65; Add-DeskRow $root 'Absolute' 34
    Add-DeskRow $root 'Percent' 39; Add-DeskRow $root 'Absolute' 52
    $top=New-DeskGrid 2 1;Add-DeskColumn $top 'Absolute' 235;Add-DeskColumn $top 'Percent' 100
    $head=New-DeskControl Label Heading $heading;$head.Font=[Drawing.Font]::new($form.Font.FontFamily,15,[Drawing.FontStyle]::Bold)
    $script:model=New-DeskControl Label Provider '读取本地接口…';$model.TextAlign='MiddleRight'
    Add-DeskItem $top $head 0 0;Add-DeskItem $top $model 1 0;Add-DeskItem $root $top 0 0
    $script:privacy=New-DeskControl Label Privacy '请先选择聊天。发送前可在这里查看审查模型会收到哪些内容。'
    $privacy.ForeColor=[Drawing.Color]::DimGray;Add-DeskItem $root $privacy 0 1
    $bar=New-DeskGrid 3 1;Add-DeskColumn $bar 'Absolute' 92;Add-DeskColumn $bar 'Percent' 100;Add-DeskColumn $bar 'Absolute' 98
    Add-DeskItem $bar (New-DeskControl Label Choose '聊天或任务') 0 0
    $script:picker=New-DeskControl ComboBox TaskPicker ''; $picker.AccessibleName='选择 Codex 聊天或审查任务';$picker.DropDownStyle='DropDownList'
    $refresh=New-DeskControl Button Refresh '刷新列表'
    Add-DeskItem $bar $picker 1 0;Add-DeskItem $bar $refresh 2 0;Add-DeskItem $root $bar 0 2
    $script:scope=New-DeskControl Label Scope '在上方选择一个 Codex 聊天或审查任务。';Add-DeskItem $root $scope 0 3
    $script:log=New-DeskControl RichTextBox Conversation ''; $log.AccessibleName='本窗口的临时讨论';$log.ReadOnly=$true
    $log.DetectUrls=$false;$log.HideSelection=$false;$log.BackColor=[Drawing.SystemColors]::Window;Add-DeskItem $root $log 0 4
    $script:attachmentBar=New-DeskGrid 3 1;Add-DeskColumn $attachmentBar 'Absolute' 98;Add-DeskColumn $attachmentBar 'Absolute' 64;Add-DeskColumn $attachmentBar 'Percent' 100
    $script:addFiles=New-DeskControl Button Attach '添加文件';$script:clearFiles=New-DeskControl Button ClearFiles '清除'
    $script:attachmentNames=New-DeskControl Label AttachmentNames ''; $attachmentNames.ForeColor=[Drawing.Color]::DimGray
    Add-DeskItem $attachmentBar $addFiles 0 0;Add-DeskItem $attachmentBar $clearFiles 1 0;Add-DeskItem $attachmentBar $attachmentNames 2 0
    Add-DeskItem $root $attachmentBar 0 5;$attachmentBar.Visible=$false
    $composer=New-DeskGrid 3 1;Add-DeskColumn $composer 'Percent' 100;Add-DeskColumn $composer 'Absolute' 76;Add-DeskColumn $composer 'Absolute' 116
    $script:entry=New-DeskControl TextBox Message ''; $entry.AccessibleName='给审查模型的消息';$entry.Multiline=$true;$entry.ScrollBars='Vertical';$entry.MaxLength=2000
    $script:submit=New-DeskControl Button Send '发送';$script:suggest=New-DeskControl Button Suggest '整理为草案'
    Add-DeskItem $composer $entry 0 0;Add-DeskItem $composer $submit 1 0;Add-DeskItem $composer $suggest 2 0;Add-DeskItem $root $composer 0 6
    $ruleBar=New-DeskGrid 2 1;Add-DeskColumn $ruleBar 'Percent' 100;Add-DeskColumn $ruleBar 'Absolute' 170
    $script:draftTitle=New-DeskControl Label DraftTitle '规则草案 · 尚未应用'
    $script:simulate=New-DeskControl Button Simulate '模拟下一次审查';$simulate.Visible=$false
    Add-DeskItem $ruleBar $draftTitle 0 0;Add-DeskItem $ruleBar $simulate 1 0;Add-DeskItem $root $ruleBar 0 7
    $script:draft=New-DeskControl TextBox Rule ''; $draft.AccessibleName='可编辑的审查规则草案';$draft.Multiline=$true;$draft.ScrollBars='Vertical';$draft.MaxLength=2000
    Add-DeskItem $root $draft 0 8
    $foot=New-DeskGrid 2 1; Add-DeskColumn $foot 'Percent' 100;Add-DeskColumn $foot 'Absolute' 168
    $script:status=New-DeskControl Label Status '正在读取本地 Codex 聊天和审查任务…';$script:apply=New-DeskControl Button Apply '应用到本任务'
    $apply.BackColor=[Drawing.Color]::FromArgb(25,83,99);$apply.ForeColor=[Drawing.Color]::White;$apply.FlatStyle='Flat'
    Add-DeskItem $foot $status 0 0;Add-DeskItem $foot $apply 1 0;Add-DeskItem $root $foot 0 9
    $script:filling=$false;$script:viewId=0;$script:chosen=$null;$script:selectedReady=$false;$script:selectionPending=$false;$script:canApply=$false
    $script:taskItems=@();$script:rev=0;$script:appliedText='';$script:haveHistory=$false;$script:listNotice=''
    $script:waiting=$false;$script:applying=$false;$script:simulating=$false;$script:sharesSelectedChat=$false
    $refresh.Add_Click({Emit-DeskFrame @{type='list'}})
    $picker.Add_SelectedIndexChanged({
        if ($script:filling -or $picker.SelectedIndex -lt 0) { return }
        $new=$script:taskItems[$picker.SelectedIndex]
        if ((Is-DeskTask $new $script:chosen) -and ($script:selectedReady -or $script:selectionPending)) { return }
        if ($script:chosen -and ($entry.Text.Trim() -or ($draft.Text.Trim() -and $draft.Text.Trim() -cne $script:appliedText))) {
            $yes=[Windows.Forms.MessageBox]::Show($form,'切换会清空本窗口当前的讨论和未应用草案。继续吗？','切换聊天或任务','YesNo','Question')
            if ($yes -ne 'Yes') {
                $script:filling=$true
                try { for ($i=0;$i -lt $script:taskItems.Count;$i++) { if (Is-DeskTask $script:taskItems[$i] $script:chosen) { $picker.SelectedIndex=$i;break } } }
                finally { $script:filling=$false }
                return
            }
        }
        Set-DeskSelection $new
    })
    $entry.Add_TextChanged({Update-DeskButtons}); $draft.Add_TextChanged({Update-DeskButtons})
    $addFiles.Add_Click({Choose-DeskFiles});$clearFiles.Add_Click({Set-DeskFiles @()})
    $submit.Add_Click({Send-ReviewMessage 'chat'}); $suggest.Add_Click({Send-ReviewMessage 'draft'});$apply.Add_Click({Apply-ReviewRule})
    $entry.Add_KeyDown({param($sender,$ev) if ($ev.Control -and $ev.KeyCode -eq 'Enter') { $ev.SuppressKeyPress=$true;Send-ReviewMessage 'chat' }})
    $simulate.Add_Click({
        if (!$script:isDemo -or !$script:selectedReady) { return }
        $script:simulating=$true;Update-DeskButtons
        Emit-DeskFrame @{type='demoStop';view=$script:viewId;target=(Get-DeskKey $script:chosen)}
    })
    Set-DeskFiles @()
}
function Start-ReviewChatWindow {
    $utf8=[Text.UTF8Encoding]::new($false)
    $script:reader=[IO.StreamReader]::new([Console]::OpenStandardInput(),$utf8)
    $script:writer=[IO.StreamWriter]::new([Console]::OpenStandardOutput(),$utf8);$writer.AutoFlush=$true
    Initialize-ReviewChatWindow {param($frame) $writer.WriteLine((ConvertTo-Json -Depth 5 -Compress -InputObject $frame))}
    $timer=[Windows.Forms.Timer]::new();$timer.Interval=60
    $timer.Add_Tick({
        try {
            while ($script:line.IsCompleted) {
                $value=$script:line.GetAwaiter().GetResult()
                if ($null -eq $value) { $form.Close();return }
                Show-ReviewFrame (ConvertFrom-Json -InputObject $value)
                $script:line=$reader.ReadLineAsync()
            }
        } catch { $form.Close() }
    })
    $form.Add_Shown({
        Emit-DeskFrame @{type='list'}
        $script:line=$reader.ReadLineAsync();$timer.Start();$form.Activate()
    })
    try { [Windows.Forms.Application]::Run($form) }
    finally { $timer.Stop();$timer.Dispose();$form.Dispose();$reader.Dispose();$writer.Dispose() }
}
