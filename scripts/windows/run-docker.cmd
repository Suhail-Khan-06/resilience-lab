@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run-docker.ps1" %*
