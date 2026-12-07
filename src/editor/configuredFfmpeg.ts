import * as vscode from 'vscode';
import { findFfmpeg, resolveFfmpegOverride } from '../media/audio';
import { resolveFfprobe } from '../media/videoConversion';

function workspaceRoots(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
}

export function findConfiguredFfmpeg(): Promise<string | null> {
    const config = vscode.workspace.getConfiguration('unmuteVideo');
    return findFfmpeg(resolveFfmpegOverride(config.get<string>('ffmpegPath'), workspaceRoots()));
}

export function findConfiguredFfprobe(ffmpeg: string): string | undefined {
    return resolveFfprobe(ffmpeg, workspaceRoots());
}
