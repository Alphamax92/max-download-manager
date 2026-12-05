@echo off
echo Registering MDM Native Messaging Host for Chrome...
REG ADD "HKEY_CURRENT_USER\Software\Google\Chrome\NativeMessagingHosts\com.mdm.native_host" /ve /t REG_SZ /d "%~dp0mdm-native-host.json" /f
echo Done. MDM is now linked to Chrome.
pause
