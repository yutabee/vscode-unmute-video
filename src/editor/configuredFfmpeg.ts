import * as vscode from 'vscode';
import { findFfmpeg, resolveFfmpegOverride } from '../media/audio';

export function findConfiguredFfmpeg(): Promise<string | null> {
    const config = vscode.workspace.getConfiguration('unmuteVideo');
    const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
    return findFfmpeg(resolveFfmpegOverride(config.get<string>('ffmpegPath'), workspaceRoots));
}
