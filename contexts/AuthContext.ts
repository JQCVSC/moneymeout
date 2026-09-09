import React, { createContext, useState, useRef, ReactNode, useCallback, useEffect } from 'react';
import { User, CreatorProfile } from '../types';
import { 
    onAuthStateChanged,
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    signOut,
    updateProfile,
    GoogleAuthProvider,
    signInWithPopup,
    sendPasswordResetEmail,
    type User as FirebaseUser
} from "firebase/auth";
import { doc, getDoc, setDoc, updateDoc, getDocFromServer } from "firebase/firestore";
import { auth, db } from '../firebase';

const googleProvider = new GoogleAuthProvider();

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    // Non-blocking connection test; ignore initial connection sync errors gracefully
  }
}
testConnection();

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  }
}

function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Firestore Error [${operationType} on ${path}]:`, message, error);
  throw new Error(message);
}

interface AuthContextType {
  isAuthenticated: boolean;
  isLoading: boolean;
  user: User | null;
  login: (email: string, pass: string) => Promise<{success: boolean, error?: string, code?: string}>;
  logout: () => void;
  signup: (name: string, email: string, pass: string, claimedCreator?: CreatorProfile) => Promise<{success: boolean, error?: string}>;
  signInWithGoogle: (claimedCreator?: CreatorProfile) => Promise<{success: boolean, error?: string}>;
  sendPasswordReset: (email: string) => Promise<{success: boolean, error?: string}>;
  updateClaimedCreator: (updates: Partial<CreatorProfile>) => Promise<void>;
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined);

interface AuthProviderProps {
  children: ReactNode;
}

const sanitizeCreatorProfile = (profile: CreatorProfile): CreatorProfile => {
    let avatarUrl = (profile.avatarUrl || '').trim();
    if (avatarUrl.startsWith('//')) {
        avatarUrl = 'https:' + avatarUrl;
    }
    if (!avatarUrl.startsWith('http://') && !avatarUrl.startsWith('https://')) {
        avatarUrl = '';
    }

    let bannerUrl = (profile.bannerUrl || '').trim();
    if (bannerUrl.startsWith('//')) {
        bannerUrl = 'https:' + bannerUrl;
    }
    if (!bannerUrl.startsWith('http://') && !bannerUrl.startsWith('https://')) {
        bannerUrl = '';
    }

    const rawHandle = (profile.handle || '').trim();
    const handleWithAt = rawHandle.startsWith('@') ? rawHandle : (rawHandle ? `@${rawHandle}` : '@creator');

    const cleanProfile: CreatorProfile = {
        id: (profile.id || '').trim().slice(0, 128),
        name: (profile.name || 'Creator').trim().slice(0, 100),
        handle: handleWithAt.slice(0, 50),
        subscribers: typeof profile.subscribers === 'number' && !isNaN(profile.subscribers) ? Math.max(0, profile.subscribers) : 0,
        description: (profile.description || '').slice(0, 5000),
        avatarUrl,
        bannerUrl,
        balance: 0, // Always initialize balance to 0 for new claims
    };
    return cleanProfile;
};


export const AuthProvider: React.FC<AuthProviderProps> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const isAuthActionInProgressRef = useRef(false);

  const fetchUserDocument = async (firebaseUser: FirebaseUser): Promise<User | null> => {
      const path = `users/${firebaseUser.uid}`;
      try {
          const userRef = doc(db, 'users', firebaseUser.uid);
          let userSnap = await getDoc(userRef);
          
          // If document doesn't exist yet, retry once after 600ms (in case of replication lag or in-flight creation)
          if (!userSnap.exists()) {
              await new Promise(resolve => setTimeout(resolve, 600));
              userSnap = await getDoc(userRef);
          }

          if (userSnap.exists()) {
            return userSnap.data() as User;
          } else {
            // Auto-heal: If user is authenticated in Firebase Auth but has no document in Firestore,
            // construct and create the baseline user document so they aren't permanently locked out.
            const userEmail = (firebaseUser.email || '').trim();
            const fallbackName = firebaseUser.displayName || (userEmail ? userEmail.split('@')[0] : 'User');
            const baseUser: User = {
                uid: firebaseUser.uid,
                email: userEmail,
                name: fallbackName.slice(0, 100),
            };
            try {
                await setDoc(userRef, baseUser);
                console.log("Auto-created baseline user document for uid:", firebaseUser.uid);
                return baseUser;
            } catch (createErr) {
                console.warn("Could not auto-create user document:", createErr);
                return null;
            }
          }
      } catch (error) {
          console.error("fetchUserDocument error on path", path, error);
          return null;
      }
  };

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser: FirebaseUser | null) => {
        // If an explicit sign-in / sign-up action is actively processing, skip this listener pass
        // to prevent premature nullification or race condition overwrites.
        if (isAuthActionInProgressRef.current) {
            return;
        }

        setIsLoading(true);
        if (firebaseUser) {
            const userDoc = await fetchUserDocument(firebaseUser);
            if (!isAuthActionInProgressRef.current) {
                setUser(userDoc);
            }
        } else {
            if (!isAuthActionInProgressRef.current) {
                setUser(null);
            }
        }
        if (!isAuthActionInProgressRef.current) {
            setIsLoading(false);
        }
    });

    return () => unsubscribe();
  }, []);

  const login = async (email: string, pass: string): Promise<{success: boolean, error?: string, code?: string}> => {
    isAuthActionInProgressRef.current = true;
    setIsLoading(true);
    try {
        const userCredential = await signInWithEmailAndPassword(auth, email, pass);
        // Explicitly fetch user doc after login to prevent race condition
        const userDoc = await fetchUserDocument(userCredential.user);
        if (userDoc) {
            setUser(userDoc);
            setIsLoading(false);
            return { success: true };
        } else {
            throw new Error("User profile not found. Please contact support.");
        }
    } catch (error: any) {
        setIsLoading(false);
        return { success: false, error: error.message, code: error.code };
    } finally {
        isAuthActionInProgressRef.current = false;
    }
  };
  
  const signup = async (name: string, email: string, pass: string, claimedCreator?: CreatorProfile): Promise<{success: boolean, error?: string}> => {
    isAuthActionInProgressRef.current = true;
    setIsLoading(true);
    try {
        const userCredential = await createUserWithEmailAndPassword(auth, email, pass);
        const firebaseUser = userCredential.user;
        if (firebaseUser) {
            await updateProfile(firebaseUser, { displayName: name });
            
            const sanitizedName = (name || 'User').trim().slice(0, 100);
            const userEmail = (firebaseUser.email || email || '').trim();
            const newUser: User = {
                uid: firebaseUser.uid,
                email: userEmail,
                name: sanitizedName,
            };

            if (claimedCreator) {
                // Check if creator is already claimed
                const creatorRef = doc(db, 'creators', claimedCreator.id);
                const creatorSnap = await getDoc(creatorRef);
                if (creatorSnap.exists() && creatorSnap.data()?.ownerUid && creatorSnap.data()?.ownerUid !== firebaseUser.uid) {
                    throw new Error("This creator channel is already claimed by another user.");
                }

                newUser.claimedCreator = sanitizeCreatorProfile(claimedCreator);
            }
            
            // 1. Create the user document FIRST so Firestore rules know this user owns the creator profile
            const path = `users/${firebaseUser.uid}`;
            try {
                await setDoc(doc(db, 'users', firebaseUser.uid), newUser);
            } catch (error) {
                handleFirestoreError(error, OperationType.WRITE, path);
            }

            // 2. Initialize creator document SECOND (after user profile is created)
            if (claimedCreator && newUser.claimedCreator) {
                try {
                    const creatorRef = doc(db, 'creators', claimedCreator.id);
                    const creatorPayload: Record<string, any> = {
                        ownerUid: firebaseUser.uid,
                        name: newUser.claimedCreator.name,
                        handle: newUser.claimedCreator.handle,
                    };
                    if (newUser.claimedCreator.avatarUrl) {
                        creatorPayload.avatarUrl = newUser.claimedCreator.avatarUrl;
                    }
                    if (newUser.claimedCreator.bannerUrl) {
                        creatorPayload.bannerUrl = newUser.claimedCreator.bannerUrl;
                    }

                    await setDoc(creatorRef, creatorPayload, { merge: true });
                } catch (creatorErr) {
                    console.warn("Non-fatal creator document sync error during signup:", creatorErr);
                }
            }

            setUser(newUser);
        }
        setIsLoading(false);
        return { success: true };
    } catch (error: any) {
        setIsLoading(false);
        return { success: false, error: error.message };
    } finally {
        isAuthActionInProgressRef.current = false;
    }
  };

  const signInWithGoogle = async (claimedCreator?: CreatorProfile): Promise<{success: boolean, error?: string}> => {
    isAuthActionInProgressRef.current = true;
    setIsLoading(true);
    try {
        const result = await signInWithPopup(auth, googleProvider);
        const firebaseUser = result.user;
        const userRef = doc(db, "users", firebaseUser.uid);
        const path = `users/${firebaseUser.uid}`;
        
        let docSnap;
        try {
            docSnap = await getDoc(userRef);
        } catch (error) {
            handleFirestoreError(error, OperationType.GET, path);
        }
        
        let finalUser: User;
        const userEmail = (firebaseUser.email || '').trim();
        const rawName = firebaseUser.displayName || (userEmail ? userEmail.split('@')[0] : 'Creator');
        const userName = rawName.trim().slice(0, 100);

        if (!docSnap?.exists()) {
            // First time signing in with Google. If they are claiming a channel, sanitize it.
            finalUser = {
                uid: firebaseUser.uid,
                name: userName,
                email: userEmail,
            };
            if (claimedCreator) {
                // Check if creator is already claimed
                const creatorRef = doc(db, 'creators', claimedCreator.id);
                const creatorSnap = await getDoc(creatorRef);
                if (creatorSnap.exists() && creatorSnap.data()?.ownerUid && creatorSnap.data()?.ownerUid !== firebaseUser.uid) {
                    throw new Error("This creator channel is already claimed by another user.");
                }

                finalUser.claimedCreator = sanitizeCreatorProfile(claimedCreator);
            }

            // 1. Create user document FIRST
            try {
                await setDoc(userRef, finalUser);
            } catch (error) {
                handleFirestoreError(error, OperationType.WRITE, path);
            }

            // 2. Initialize creator document SECOND
            if (claimedCreator && finalUser.claimedCreator) {
                try {
                    const creatorRef = doc(db, 'creators', claimedCreator.id);
                    const creatorPayload: Record<string, any> = {
                        ownerUid: firebaseUser.uid,
                        name: finalUser.claimedCreator.name,
                        handle: finalUser.claimedCreator.handle,
                    };
                    if (finalUser.claimedCreator.avatarUrl) {
                        creatorPayload.avatarUrl = finalUser.claimedCreator.avatarUrl;
                    }
                    if (finalUser.claimedCreator.bannerUrl) {
                        creatorPayload.bannerUrl = finalUser.claimedCreator.bannerUrl;
                    }

                    await setDoc(creatorRef, creatorPayload, { merge: true });
                } catch (creatorErr) {
                    console.warn("Non-fatal creator document sync error during Google sign-in:", creatorErr);
                }
            }
        } else {
            const existingUser = docSnap.data() as User;
            finalUser = { ...existingUser };

            // Existing Google user, now claiming or updating channel.
            if (claimedCreator) {
                const creatorId = claimedCreator.id;
                const creatorRef = doc(db, 'creators', creatorId);
                const creatorSnap = await getDoc(creatorRef);
                if (creatorSnap.exists() && creatorSnap.data()?.ownerUid && creatorSnap.data()?.ownerUid !== firebaseUser.uid) {
                    throw new Error("This creator channel is already claimed by another user.");
                }

                const sanitizedCreator = sanitizeCreatorProfile(claimedCreator);
                const updateData = { claimedCreator: sanitizedCreator };
                try {
                    await updateDoc(userRef, updateData);
                } catch (error) {
                    handleFirestoreError(error, OperationType.WRITE, path);
                }

                // Initialize creator document
                try {
                    const creatorPayload: Record<string, any> = {
                        ownerUid: firebaseUser.uid,
                        name: sanitizedCreator.name,
                        handle: sanitizedCreator.handle,
                    };
                    if (sanitizedCreator.avatarUrl) {
                        creatorPayload.avatarUrl = sanitizedCreator.avatarUrl;
                    }
                    if (sanitizedCreator.bannerUrl) {
                        creatorPayload.bannerUrl = sanitizedCreator.bannerUrl;
                    }

                    await setDoc(creatorRef, creatorPayload, { merge: true });
                } catch (creatorErr) {
                    console.warn("Non-fatal creator document sync error during existing Google user claim:", creatorErr);
                }

                finalUser = { ...existingUser, ...updateData };
            }
        }
        setUser(finalUser);
        setIsLoading(false);
        return { success: true };
    } catch (error: any) {
        setIsLoading(false);
        console.error("signInWithGoogle error:", error);
        return { success: false, error: error.message || "Google sign-in failed. Please try again." };
    } finally {
        isAuthActionInProgressRef.current = false;
    }
  };
  
  const sendPasswordReset = async (email: string): Promise<{success: boolean, error?: string}> => {
      try {
          await sendPasswordResetEmail(auth, email);
          return { success: true };
      } catch (error: any) {
          return { success: false, error: error.message };
      }
  };

  const logout = async () => {
    await signOut(auth);
    setUser(null);
  };
  
  const updateClaimedCreator = useCallback(async (updates: Partial<CreatorProfile>) => {
      if (!user || !user.claimedCreator) return;
      
      const userRef = doc(db, 'users', user.uid);
      const path = `users/${user.uid}`;
      
      // Use dot notation for updating nested fields. This is safer and more efficient.
      const updatePayload: { [key: string]: any } = {};
      for (const key in updates) {
          if (Object.prototype.hasOwnProperty.call(updates, key)) {
              updatePayload[`claimedCreator.${key}`] = (updates as any)[key];
          }
      }

      if (Object.keys(updatePayload).length === 0) return;

      try {
          await updateDoc(userRef, updatePayload);
      } catch (error) {
          handleFirestoreError(error, OperationType.WRITE, path);
      }

      // Update local state safely
      setUser(currentUser => {
          if (!currentUser || !currentUser.claimedCreator) return null;
          return {
              ...currentUser,
              claimedCreator: {
                  ...currentUser.claimedCreator,
                  ...updates,
              },
          };
      });
  }, [user]);

  const value = {
    isAuthenticated: !!user,
    isLoading,
    user,
    login,
    logout,
    signup,
    signInWithGoogle,
    sendPasswordReset,
    updateClaimedCreator
  };

  return React.createElement(AuthContext.Provider, { value }, children);
};