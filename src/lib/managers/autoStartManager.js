import path from "path";
import { runPowershell } from "../runPowershell";
import { STRING_METADATA } from "../strings";

/**
 * Uses Powershell to generate a scheduled task that starts the tray application
 */
const enableStartOnLaunch = () => {
  console.log("Enabling automatic start with Windows");
  // the .vbs launcher starts the app without flashing a console window
  let actionPath = path.normalize(__dirname + "/../app-launcher.vbs");

  let psCommand = `
        $name = "${STRING_METADATA.name}";
        $description = "Runs ${STRING_METADATA.friendlyname} app at login";
        $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name;
        $action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument '"${actionPath}"';
        $trigger = New-ScheduledTaskTrigger -AtLogon -User $user;
        $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest;
        $settings = New-ScheduledTaskSettingsSet -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries -DontStopOnIdleEnd -ExecutionTimeLimit 0;
        $task = New-ScheduledTask -Description $description -Action $action -Principal $principal -Trigger $trigger -Settings $settings;

        Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue;
        Register-ScheduledTask $name -InputObject $task;
    `;

  runPowershell({
    stdout: false,
    commands: [psCommand],
    callback: () => {},
  });

  actionPath = null;
  psCommand = null;
};

/**
 * Uses Powershell to remove the generated startup task
 */
const disableStartOnLaunch = () => {
  console.log("Disabling automatic start with Windows");
  let psCommand = `
        $name = "${STRING_METADATA.name}";
        Unregister-ScheduledTask -TaskName $name -Confirm:$false;
    `;
  runPowershell({
    stdout: false,
    commands: [psCommand],
    callback: () => {},
  });

  psCommand = null;
};

export { enableStartOnLaunch, disableStartOnLaunch };
