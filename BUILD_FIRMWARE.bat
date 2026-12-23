@echo off
setlocal
cd /d "%~dp0"

set "CLI=%~dp0.arduino-cli\arduino-cli.exe"
set "CFG=%~dp0.arduino-cli\arduino-cli.yaml"
set "FW_DIR=%~dp0firmware"
set "SKETCH=%~dp0HomeSaver_ESP32_BLE"
set "ESPTOOL=%~dp0.arduino-cli\data\packages\esp32\tools\esptool_py\4.5.1\esptool.exe"
set "BOOT_APP0=%~dp0.arduino-cli\data\packages\esp32\hardware\esp32\2.0.17\tools\partitions\boot_app0.bin"

if not exist "%CLI%" (
  echo [Firmware] ERROR: arduino-cli not found at "%CLI%".
  echo [Firmware] Install arduino-cli with esp32:esp32 core or see README.md.
  exit /b 1
)

if not exist "%FW_DIR%" mkdir "%FW_DIR%"

REM Use min_spiffs partition scheme for larger app + OTA support (addresses M-03)
echo [Firmware] Compiling HomeSaver_ESP32_BLE.ino for ESP32 (PartitionScheme=min_spiffs)...
"%CLI%" --config-file "%CFG%" compile --fqbn esp32:esp32:esp32:PartitionScheme=min_spiffs --output-dir "%FW_DIR%" "%SKETCH%"
if errorlevel 1 (
  echo [Firmware] ERROR: Compilation failed.
  exit /b 1
)

echo [Firmware] Merging bootloader, partitions, boot_app0, and app into merged.bin...
"%ESPTOOL%" --chip esp32 merge_bin -o "%FW_DIR%\merged.bin" --flash_mode dio --flash_freq 80m --flash_size 4MB 0x1000 "%FW_DIR%\HomeSaver_ESP32_BLE.ino.bootloader.bin" 0x8000 "%FW_DIR%\HomeSaver_ESP32_BLE.ino.partitions.bin" 0xe000 "%BOOT_APP0%" 0x10000 "%FW_DIR%\HomeSaver_ESP32_BLE.ino.bin"
if errorlevel 1 (
  echo [Firmware] ERROR: Failed to create merged.bin.
  exit /b 1
)

REM Clean up huge .elf and .map debug bloat (~39MB) automatically (addresses M-09)
if exist "%FW_DIR%\HomeSaver_ESP32_BLE.ino.elf" del /f /q "%FW_DIR%\HomeSaver_ESP32_BLE.ino.elf" >nul 2>&1
if exist "%FW_DIR%\HomeSaver_ESP32_BLE.ino.map" del /f /q "%FW_DIR%\HomeSaver_ESP32_BLE.ino.map" >nul 2>&1

python -c "import json, time; p=r'firmware\manifest.json'; d={'name':'HomeSaver AI ESP32 Firmware (Hardened)','version':time.strftime('2.0.%Y%m%d%H%M'),'new_install_prompt_erase':False,'builds':[{'chipFamily':'ESP32','parts':[{'path':'merged.bin','offset':0}]}]}; open(p,'w',encoding='utf-8').write(json.dumps(d,indent=2)+'\n'); print('[Firmware] Ready:', d['version'])"
exit /b 0
