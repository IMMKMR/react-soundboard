import React, { useState, useEffect, useCallback } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { Header } from './components/Header';
import { SoundGrid } from './components/SoundGrid';
import { Mixer } from './components/Mixer';
import { EditModal } from './components/EditModal';
import { SoundButton } from './components/SoundButton';
import { audioEngine } from './lib/AudioEngine';
import { ProjectManager } from './lib/ProjectManager';

export default function App() {
  const [cues, setCues] = useState([]);
  const [scenes, setScenes] = useState(['default']);
  const [activeNodes, setActiveNodes] = useState(new Map());
  const [fileMap, setFileMap] = useState(new Map());
  
  const [globalFadeTime, setGlobalFadeTime] = useState(2.0);
  const [editingCueId, setEditingCueId] = useState(null);

  const [selectedMixerTrackId, setSelectedMixerTrackId] = useState(null);
  const isEmptyMode = new URLSearchParams(window.location.search).has('empty');
  const [isLoadingDefault, setIsLoadingDefault] = useState(!isEmptyMode);
  
  const cuesRef = React.useRef(cues);
  useEffect(() => {
    cuesRef.current = cues;
  }, [cues]);

  // Auto-load bundled show manifest on startup (unless ?empty)
  useEffect(() => {
    if (isEmptyMode) return;
    let cancelled = false;
    const loadDefault = async () => {
      try {
        const res = await fetch(`${import.meta.env.BASE_URL}show/project.json`);
        if (!res.ok) return;
        const metadata = await res.json();
        if (cancelled || !metadata?.cues) return;

        setCues(metadata.cues);
        const newScenes = new Set(['default']);
        metadata.cues.forEach(c => c.scene && newScenes.add(c.scene));
        setScenes(Array.from(newScenes).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));
        setIsLoadingDefault(false);

        // Background prefetch smaller tracks (<15MB) for instant zero-lag playback
        const seen = new Set();
        for (const cue of metadata.cues) {
          if (cancelled || !cue.remoteUrl || seen.has(cue.fileName)) continue;
          seen.add(cue.fileName);
          if (cue.fileSize && cue.fileSize > 15 * 1024 * 1024) continue;
          try {
            const audioRes = await fetch(`${import.meta.env.BASE_URL}${cue.remoteUrl}`);
            if (!audioRes.ok || cancelled) continue;
            const blob = await audioRes.blob();
            const file = new File([blob], cue.fileName, { type: blob.type || 'audio/mpeg' });
            setFileMap(prev => {
              const next = new Map(prev);
              next.set(cue.fileName, file);
              return next;
            });
          } catch (err) {
            console.warn("Background prefetch skipped:", cue.fileName, err);
          }
        }
      } catch (e) {
        console.error("Failed to auto-load default soundboard:", e);
      } finally {
        if (!cancelled) setIsLoadingDefault(false);
      }
    };
    loadDefault();
    return () => { cancelled = true; };
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.target.tagName === 'TEXTAREA' || (e.target.tagName === 'INPUT' && e.target.type !== 'range')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        handleFadeAll();
      } else if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        handleStopAll();
      } else {
        // Handle number keys 1-9 for Mixer selection / fade out
        const digitMatch = (e.code || "").match(/^(?:Digit|Numpad)([1-9])$/);
        if (digitMatch) {
          const index = parseInt(digitMatch[1]) - 1;
          const activeTracks = Array.from(activeNodes.keys());
          if (index < activeTracks.length) {
            e.preventDefault();
            if (e.shiftKey) {
              handleFadeOut(activeTracks[index], globalFadeTime);
            } else {
              setSelectedMixerTrackId(activeTracks[index]);
            }
            return;
          }
        }
        
        // Handle +/- for selected active track volume
        if (e.key === '=' || e.key === '+' || e.key === '-' || e.code === 'NumpadAdd' || e.code === 'NumpadSubtract') {
          if (selectedMixerTrackId && activeNodes.has(selectedMixerTrackId)) {
            e.preventDefault();
            const adjustment = (e.key === '-' || e.code === 'NumpadSubtract') ? -5 : 5;
            setCues(prev => {
              const next = prev.map(c => {
                if (c.id === selectedMixerTrackId) {
                  const currentVol = Number(c.volume) || 0;
                  const newVol = Math.min(300, Math.max(0, currentVol + adjustment));
                  audioEngine.setVolume(c.id, newVol);
                  return { ...c, volume: newVol };
                }
                return c;
              });
              return next;
            });
            return;
          }
        }

        // Check hotkeys
        const hotkeyMatches = cues.filter(c => c.hotkey && c.hotkey.toLowerCase() === e.key.toLowerCase());
        if (hotkeyMatches.length > 0) {
          e.preventDefault();
          hotkeyMatches.forEach(match => {
            handleToggle(match.id);
          });
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [cues, activeNodes, globalFadeTime, selectedMixerTrackId]);

  const updateActiveNodes = useCallback(() => {
    setActiveNodes(new Map(audioEngine.activeNodes));
  }, []);

  // Make sure to sync active nodes map state with audio engine
  useEffect(() => {
    const interval = setInterval(() => {
      if (activeNodes.size !== audioEngine.activeNodes.size) {
        updateActiveNodes();
      }
    }, 200);
    return () => clearInterval(interval);
  }, [activeNodes, updateActiveNodes]);

  // Audio Import
  const handleImportAudio = async (e) => {
    const files = Array.from(e.target.files);
    e.target.value = ''; // reset
    if (files.length === 0) return;

    const audioExtensions = ['.wav', '.mp3', '.ogg', '.m4a', '.flac', '.aac', '.mpeg', '.webm'];
    const validFiles = files.filter(f => audioExtensions.includes('.' + f.name.split('.').pop().toLowerCase()));
    
    if (validFiles.length === 0) {
      alert("No valid audio files found.");
      return;
    }

    const newCues = [];
    const newFileMap = new Map(fileMap);

    for (const file of validFiles) {
      newFileMap.set(file.name, file);
      
      // Auto-parse scene
      let name = file.name.replace(/\.[^/.]+$/, "").replace(/[-_]/g, ' ');
      let scene = 'default';
      const sceneMatch = name.match(/^(?:scene|sc|s)?\s*(\d+)(?:\.\d+)?\s*[-–]?\s*(.*)/i);
      if (sceneMatch) {
        scene = `Scene ${parseInt(sceneMatch[1], 10)}`;
        name = sceneMatch[2].trim();
      }
      if (name.length > 0) {
        name = name.charAt(0).toUpperCase() + name.slice(1);
      }

      newCues.push({
        id: uuidv4(),
        name: name || 'Audio File',
        scene: scene,
        fileName: file.name,
        volume: 100,
        loop: false,
        fadeInDuration: 0,
        fadeOutDuration: 1,
        pinned: false,
        trimStart: 0,
        trimEnd: 0,
        speed: 1.0,
        reverb: 0,
        playNext: null,
        order: cues.length + newCues.length
      });
      
      if (!scenes.includes(scene)) {
        setScenes(prev => [...prev, scene].sort((a,b) => a.localeCompare(b, undefined, {numeric: true})));
      }

      try {
        const arrayBuffer = await file.arrayBuffer();
        await audioEngine.decodeAudio(file.name, arrayBuffer);
      } catch (e) {
        console.error("Failed to decode audio file on import", e);
      }
    }

    setFileMap(newFileMap);
    setCues(prev => [...prev, ...newCues]);
  };

  const handleAddScene = () => {
    const name = prompt("Enter scene name:");
    if (name && !scenes.includes(name)) {
      setScenes(prev => [...prev, name].sort((a,b) => a.localeCompare(b, undefined, {numeric: true})));
    }
  };

  const handleRemoveScene = (sceneName) => {
    if (window.confirm(`Remove scene "${sceneName}"? Any sounds will move to Uncategorized.`)) {
      setCues(prev => prev.map(c => c.scene === sceneName ? { ...c, scene: 'default' } : c));
      setScenes(prev => prev.filter(s => s !== sceneName));
    }
  };

  const handlePlay = async (cueId, optionalPlayChain, overrideFadeIn = null) => {
    const playChain = optionalPlayChain instanceof Set ? optionalPlayChain : new Set();
    if (playChain.has(cueId)) {
      console.warn("Infinite play loop detected. Stopping chain.");
      return;
    }
    const newPlayChain = new Set(playChain).add(cueId);

    const cue = cues.find(c => c.id === cueId);
    if (!cue) return;

    await audioEngine.ensureResumed();

    let buffer = audioEngine.getBuffer(cue.fileName);
    if (!buffer) {
      let file = fileMap.get(cue.fileName);
      if (!file && cue.remoteUrl) {
        try {
          const res = await fetch(`${import.meta.env.BASE_URL}${cue.remoteUrl}`);
          if (res.ok) {
            const blob = await res.blob();
            file = new File([blob], cue.fileName, { type: blob.type || 'audio/mpeg' });
            setFileMap(prev => {
              const next = new Map(prev);
              next.set(cue.fileName, file);
              return next;
            });
          }
        } catch (e) {
          console.error("Failed to fetch remote audio:", cue.remoteUrl, e);
        }
      }
      if (!file) {
        alert("Audio file not found in memory. Please re-import or reload workspace.");
        return;
      }
      try {
        const arrayBuffer = await file.arrayBuffer();
        buffer = await audioEngine.decodeAudio(cue.fileName, arrayBuffer);
      } catch (e) {
        alert("Failed to decode audio file: " + cue.fileName);
        return;
      }
    }

    audioEngine.play(cue.id, buffer, {
      volume: cue.volume,
      loop: cue.loop,
      fadeInDuration: overrideFadeIn !== null ? overrideFadeIn : (cue.fadeInDuration || 0),
      trimStart: cue.trimStart || 0,
      trimEnd: cue.trimEnd || 0,
      speed: cue.speed || 1.0,
      reverb: cue.reverb || 0,
      onEnded: () => {
        updateActiveNodes();
        const currentCue = cuesRef.current.find(c => c.id === cue.id);
        if (currentCue && currentCue.playNext) {
          handlePlay(currentCue.playNext, newPlayChain);
        }
      }
    });
    
    updateActiveNodes();
  };

  const handleFadeOut = (cueId, duration, optionalPlayChain) => {
    const playChain = optionalPlayChain instanceof Set ? optionalPlayChain : new Set();
    if (playChain.has(cueId)) return;
    const newPlayChain = new Set(playChain).add(cueId);

    const cue = cues.find(c => c.id === cueId);
    if (cue) {
      audioEngine.fadeOut(cueId, duration);
      setTimeout(() => {
        updateActiveNodes();
        const currentCue = cuesRef.current.find(c => c.id === cueId);
        if (currentCue && currentCue.playNext) {
          handlePlay(currentCue.playNext, newPlayChain);
        }
      }, duration * 1000 + 100);
    }
  };

  const handleToggle = (cueId) => {
    if (activeNodes.has(cueId)) {
      const cue = cues.find(c => c.id === cueId);
      if (cue && cue.fadeOutDuration > 0) {
        handleFadeOut(cueId, cue.fadeOutDuration);
      } else {
        handleStop(cueId);
      }
    } else {
      handlePlay(cueId);
    }
  };

  const handleStop = (cueId) => {
    audioEngine.stop(cueId);
    updateActiveNodes();
  };

  const handleFadeAll = () => {
    audioEngine.fadeOutAll(globalFadeTime);
    setTimeout(updateActiveNodes, globalFadeTime * 1000 + 100);
  };

  const handleStopAll = () => {
    audioEngine.stopAll();
    updateActiveNodes();
  };

  const handleVolumeChange = (cueId, volume) => {
    setCues(prev => prev.map(c => c.id === cueId ? { ...c, volume } : c));
    audioEngine.setVolume(cueId, volume);
  };

  const handleSpeedChange = (cueId, speed) => {
    setCues(prev => prev.map(c => c.id === cueId ? { ...c, speed } : c));
    audioEngine.setSpeed(cueId, speed);
  };

  const handleReverbChange = (cueId, reverb) => {
    setCues(prev => prev.map(c => c.id === cueId ? { ...c, reverb } : c));
    audioEngine.setReverb(cueId, reverb);
  };

  const handleSeek = (cueId, timeSeconds) => {
    audioEngine.seek(cueId, timeSeconds);
  };

  const handleDropCue = (cueId, targetScene, targetIndex = -1) => {
    setCues(prev => {
      let newCues = prev.map(c => c.id === cueId ? { ...c, scene: targetScene } : c);
      if (targetIndex >= 0) {
        const cueToMove = newCues.find(c => c.id === cueId);
        let sceneCues = newCues.filter(c => c.scene === targetScene && c.id !== cueId).sort((a,b) => a.order - b.order);
        sceneCues.splice(targetIndex, 0, cueToMove);
        sceneCues.forEach((c, idx) => { c.order = idx; });
      }
      return newCues;
    });
  };

  const handleTogglePin = (cueId) => {
    setCues(prev => prev.map(c => c.id === cueId ? { ...c, pinned: !c.pinned } : c));
  };

  // Edit Modal actions
  const saveEdit = (id, data) => {
    setCues(prev => prev.map(c => c.id === id ? { ...c, ...data } : c));
    if (data.scene && !scenes.includes(data.scene)) {
      setScenes(prev => [...prev, data.scene].sort((a,b) => a.localeCompare(b, undefined, {numeric: true})));
    }
    if (activeNodes.has(id)) {
      if (data.volume !== undefined) {
        audioEngine.setVolume(id, data.volume);
      }
      if (data.speed !== undefined) {
        audioEngine.setSpeed(id, data.speed);
      }
      if (data.reverb !== undefined) {
        audioEngine.setReverb(id, data.reverb);
      }
      if (data.loop !== undefined) {
        audioEngine.setLoop(id, data.loop);
      }
    }
    setEditingCueId(null);
  };

  const deleteCue = (id) => {
    handleStop(id);
    setCues(prev => prev.filter(c => c.id !== id));
    setEditingCueId(null);
  };

  const duplicateCue = (id) => {
    const cue = cues.find(c => c.id === id);
    if (cue) {
      setCues(prev => [...prev, { ...cue, id: uuidv4(), name: cue.name + ' (Copy)' }]);
    }
    setEditingCueId(null);
  };

  // Project Management
  const handleSaveProject = async () => {
    try {
      await ProjectManager.exportProject(cues, fileMap, "PotipharKiPatni");
    } catch (e) {
      alert("Failed to save project: " + e.message);
    }
  };

  const handleLoadProject = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;

    try {
      const project = await ProjectManager.importProject(file);
      handleStopAll();
      setCues(project.cues);
      
      const newScenes = new Set(['default']);
      project.cues.forEach(c => c.scene && newScenes.add(c.scene));
      setScenes(Array.from(newScenes).sort((a,b) => a.localeCompare(b, undefined, {numeric: true})));
      
      setFileMap(project.fileMap);
    } catch (e) {
      alert("Failed to load project: " + e.message);
    }
  };

  const handleClearBoard = () => {
    if (cues.length === 0 || window.confirm("Clear all sounds and start an empty board?")) {
      handleStopAll();
      setCues([]);
      setScenes(['default']);
      setFileMap(new Map());
      setSelectedMixerTrackId(null);
    }
  };

  return (
    <div className="app-container">
      <Header 
        onAddScene={handleAddScene}
        onImportAudio={handleImportAudio}
        onSave={handleSaveProject}
        onLoad={handleLoadProject}
        onClear={handleClearBoard}
        globalFadeTime={globalFadeTime}
        setGlobalFadeTime={setGlobalFadeTime}
        onFadeAll={handleFadeAll}
        onStopAll={handleStopAll}
      />
      
      <div className="content-wrapper">
        <div className="middle-section">
          <main className="main-content">
            {isLoadingDefault && cues.length === 0 ? (
              <div className="empty-state">
                <img
                  src={`${import.meta.env.BASE_URL}LOGO.svg`}
                  alt="Logo"
                  style={{ height: '72px', width: 'auto', marginBottom: '16px' }}
                />
                <h2>Loading Potiphar Ki Patni Soundboard...</h2>
                <p>Unpacking scenes and audio cues, please wait a moment.</p>
              </div>
            ) : (
            <SoundGrid 
              cues={cues}
              scenes={scenes}
              activeNodes={activeNodes}
              onPlay={handlePlay}
              onToggle={handleToggle}
              onFadeIn={(id) => handlePlay(id, null, globalFadeTime)}
              onStop={handleStop}
              onFadeOut={(id) => handleFadeOut(id, globalFadeTime)}
              onEdit={(id) => setEditingCueId(id)}
              onRemoveScene={handleRemoveScene}
              onVolumeChange={handleVolumeChange}
              onDropCue={handleDropCue}
              onTogglePin={handleTogglePin}
              onToggleLoop={(id) => {
                const cue = cues.find(c => c.id === id);
                if (cue) saveEdit(id, { loop: !cue.loop });
              }}
            />
            )}
          </main>
          
          <aside className="pinned-sidebar">
            <div className="pinned-header">Pinned Sounds</div>
            <div className="pinned-content">
              {cues.filter(c => c.pinned).sort((a,b) => a.order - b.order).map(cue => (
                <SoundButton
                  key={cue.id}
                  cue={cue}
                  isActive={activeNodes.has(cue.id)}
                  onPlay={handlePlay}
                  onToggle={handleToggle}
                  onFadeIn={(id) => handlePlay(id, null, globalFadeTime)}
                  onStop={handleStop}
                  onFadeOut={(id) => handleFadeOut(id, globalFadeTime)}
                  onEdit={(id) => setEditingCueId(id)}
                  onVolumeChange={handleVolumeChange}
                  onTogglePin={handleTogglePin}
                />
              ))}
            </div>
          </aside>
        </div>
        
        <Mixer 
          activeNodes={activeNodes}
          cues={cues}
          selectedTrackId={selectedMixerTrackId}
          onSelectTrack={setSelectedMixerTrackId}
          onVolumeChange={handleVolumeChange}
          onSeek={handleSeek}
          onStop={handleStop}
          onFadeIn={(id) => handlePlay(id, null, globalFadeTime)}
          onFadeOut={(id) => handleFadeOut(id, globalFadeTime)}
          onSpeedChange={handleSpeedChange}
          onReverbChange={handleReverbChange}
          onToggleLoop={(id) => {
            const cue = cues.find(c => c.id === id);
            if (cue) {
              const newLoop = !cue.loop;
              saveEdit(id, { loop: newLoop });
            }
          }}
        />
      </div>

      <div className="shortcuts-bar" style={{ display: 'flex', gap: '16px', padding: '8px 24px', background: 'rgba(0,0,0,0.5)', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
        <div><span style={{ color: 'white', fontWeight: 'bold' }}>Click</span> Play / Restart</div>
        <div><span style={{ color: 'white', fontWeight: 'bold' }}>Right Click</span> Edit Sound</div>
        <div><span style={{ color: 'white', fontWeight: 'bold' }}>Esc</span> Fade Out All</div>
        <div><span style={{ color: 'white', fontWeight: 'bold' }}>Backspace</span> Stop All Immediately</div>
        <div><span style={{ color: 'white', fontWeight: 'bold' }}>1-9</span> Select Track</div>
        <div><span style={{ color: 'white', fontWeight: 'bold' }}>Shift + 1-9</span> Fade Track</div>
        <div><span style={{ color: 'white', fontWeight: 'bold' }}>+/-</span> Selected Vol</div>
      </div>

      {editingCueId && (
        <EditModal 
          cue={cues.find(c => c.id === editingCueId)}
          cuesList={cues}
          onSave={saveEdit}
          onCancel={() => setEditingCueId(null)}
          onDelete={deleteCue}
          onDuplicate={duplicateCue}
        />
      )}
    </div>
  );
}
